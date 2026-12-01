import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { ChannelService } from './service.js';

export function channelRoutes(service: Pick<ChannelService, 'webhook'>) {
  return new Hono().post(
    '/telegram/:id/webhook',
    bodyLimit({ maxSize: 128 * 1024 }),
    async (c) => {
      const id = z.uuid().safeParse(c.req.param('id'));
      if (!id.success) return c.notFound();
      try {
        return await service.webhook(id.data, c.req.raw);
      } catch {
        return c.text('Channel delivery unavailable', 503);
      }
    },
  );
}
