import { rpc, required } from '../../rpc/context.js';
import type { ChannelService } from './service.js';

export function channelRouter(service?: ChannelService) {
  const p = rpc.channels;
  return p.router({
    get: p.get.handler(({ context, input }) =>
      required(service).get(context.userId, input.scope),
    ),
    threads: p.threads.handler(({ context, input }) =>
      required(service).targets.threadOptions(context.userId, input.scope),
    ),
    getTarget: p.getTarget.handler(({ context, input }) =>
      required(service).targets.getTarget(
        context.userId,
        input.scope,
        input.connectionId,
      ),
    ),
    setTarget: p.setTarget.handler(({ context, input }) =>
      required(service).targets.setTarget(
        context.userId,
        input.scope,
        input.connectionId,
        input.target,
      ),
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
