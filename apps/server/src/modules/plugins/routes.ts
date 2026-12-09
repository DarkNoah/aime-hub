import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Auth } from '@aime/auth';
import { hasAdminRole } from '@aime/shared';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import { pluginAccessConfigurationSchema } from '@app/plugin-sdk';
import { PluginAccessError } from './access.js';
import { PluginError, type PluginService } from './service.js';

export function pluginRoutes(
  auth: Auth,
  plugins: PluginService,
  origins: readonly string[],
) {
  const app = new Hono<PluginHttpEnv>();
  app.use('*', bodyLimit({ maxSize: 128 * 1024 }));
  for (const { manifest } of plugins.definitions) {
    const receive = plugins.webhook(manifest.id);
    if (receive)
      app.post(`/${manifest.id}/webhooks/:endpoint`, (c) =>
        receive(c.req.param('endpoint'), c.req.raw),
      );
  }
  app.use('*', async (c, next) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ code: 'UNAUTHORIZED' }, 401);
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) &&
      !origins.includes(c.req.header('origin') ?? '')
    )
      return c.json({ code: 'FORBIDDEN' }, 403);
    c.set('userId', session.user.id);
    c.set('isAdmin', hasAdminRole(session.user.role));
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.get('/', async (c) =>
    c.json(
      c.get('isAdmin')
        ? await plugins.list()
        : await plugins.listForUser(c.get('userId')),
    ),
  );
  app.get('/:id/access', async (c) => {
    if (!c.get('isAdmin')) return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await plugins.access.get(c.req.param('id')));
  });
  app.put('/:id/access', async (c) => {
    if (!c.get('isAdmin')) return c.json({ code: 'FORBIDDEN' }, 403);
    const body = pluginAccessConfigurationSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!body.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    return c.json(await plugins.access.save(c.req.param('id'), body.data));
  });
  app.put('/:id/enabled', async (c) => {
    if (!c.get('isAdmin')) return c.json({ code: 'FORBIDDEN' }, 403);
    const body = z
      .strictObject({ enabled: z.boolean() })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    return c.json(
      await plugins.setEnabled(c.req.param('id'), body.data.enabled),
    );
  });
  app.get('/:id/config', async (c) => {
    if (!c.get('isAdmin')) return c.json({ code: 'FORBIDDEN' }, 403);
    return c.json(await plugins.getConfig(c.req.param('id')));
  });
  app.put('/:id/config', async (c) => {
    if (!c.get('isAdmin')) return c.json({ code: 'FORBIDDEN' }, 403);
    const body = z
      .strictObject({
        config: z.record(z.string(), z.unknown()),
        revision: z.string().min(1).max(100),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    return c.json(
      await plugins.setConfig(
        c.req.param('id'),
        body.data.config,
        body.data.revision,
      ),
    );
  });
  for (const { manifest } of plugins.definitions) {
    app.use(`/${manifest.id}/*`, async (c, next) => {
      await plugins.assertAccessible(manifest.id, c.get('userId'));
      await next();
    });
    const api = plugins.api(manifest.id);
    if (api) app.route(`/${manifest.id}`, api);
  }
  app.onError(async (error, c) => {
    if (error instanceof PluginAccessError)
      return c.json(
        { code: error.code },
        error.status as 400 | 403 | 404 | 409,
      );
    // A failed stop can still persist enabled=false. Return the actual
    // status so the admin switch never stays on after a cleanup failure.
    const isToggle =
      c.get('isAdmin') &&
      c.req.method === 'PUT' &&
      (c.req.path.endsWith('/enabled') || c.req.path.endsWith('/config'));
    const plugin = isToggle
      ? (await plugins.list().catch(() => [])).find(
          (p) => p.id === c.req.param('id'),
        )
      : undefined;
    if (error instanceof PluginError)
      return c.json(
        { code: error.code, plugin, issues: error.issues },
        error.status as 400 | 404 | 409 | 503,
      );
    console.error(
      'Plugin request failed',
      error instanceof Error ? error.name : 'UnknownError',
    );
    return c.json({ code: 'INTERNAL_ERROR', plugin }, 500);
  });
  return app;
}
