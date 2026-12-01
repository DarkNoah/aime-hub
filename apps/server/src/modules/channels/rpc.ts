import { rpc, required } from '../../rpc/context.js';
import type { ChannelService } from './service.js';

export function channelRouter(service?: ChannelService) {
  const p = rpc.channels;
  return p.router({
    get: p.get.handler(({ context, input }) =>
      required(service).get(context.userId, input.scope),
    ),
    threads: p.threads.handler(({ context, input }) =>
      required(service).threadOptions(context.userId, input.scope),
    ),
    saveTelegram: p.saveTelegram.handler(({ context, input }) =>
      required(service).save(context.userId, input.scope, input.data),
    ),
    registerTelegram: p.registerTelegram.handler(({ context, input }) =>
      required(service).register(
        context.userId,
        input.scope,
        context.headers.get('origin') ?? '',
      ),
    ),
    removeTelegram: p.removeTelegram.handler(({ context, input }) =>
      required(service).remove(context.userId, input.scope),
    ),
  });
}
