import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { webhookEndpointIdSchema } from '@aime/shared/channels';
import type { ChannelService } from './service.js';

export function channelRoutes(
  service: Pick<ChannelService, 'webhook' | 'webhooks'>,
) {
  const app = new Hono();
  const receive = (
    path: string,
    idSchema: z.ZodType<string>,
    handler: (id: string, request: Request) => Promise<Response>,
  ) =>
    app.post(path, bodyLimit({ maxSize: 128 * 1024 }), async (c) => {
      const id = idSchema.safeParse(c.req.param('id'));
      if (!id.success) return c.notFound();
      try {
        return await handler(id.data, c.req.raw);
      } catch {
        return c.text('Channel delivery unavailable', 503);
      }
    });
  receive('/telegram/:id/webhook', z.uuid(), (id, request) =>
    service.webhook(id, request),
  );
  receive('/webhook/:id', webhookEndpointIdSchema, (id, request) =>
    service.webhooks.receive(id, request),
  );
  return app;
}
