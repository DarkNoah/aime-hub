import { rpc, required } from '../../rpc/context.js';
import type { ChannelService } from './service.js';

export function channelRouter(service?: ChannelService) {
  const p = rpc.channels;
  return p.router({
    get: p.get.handler(({ context, input }) =>
      required(service).get(context.userId, input.scope),
    ),
    getWebhook: p.getWebhook.handler(({ context, input }) =>
      required(service).webhooks.get(context.userId, input.scope),
    ),
    listWebhooks: p.listWebhooks.handler(({ context, input }) =>
      required(service).webhooks.list(context.userId, input.scope),
    ),
    createWebhook: p.createWebhook.handler(({ context, input }) =>
      required(service).webhooks.save(context.userId, input.scope, input.data, {
        requestId: input.requestId,
        endpointId: input.endpointId,
      }),
    ),
    saveWebhook: p.saveWebhook.handler(({ context, input }) =>
      required(service).webhooks.save(context.userId, input.scope, input.data, {
        connectionId: input.connectionId,
      }),
    ),
    removeWebhook: p.removeWebhook.handler(({ context, input }) =>
      required(service).webhooks.remove(
        context.userId,
        input.scope,
        input.connectionId,
      ),
    ),
    triggerWebhook: p.triggerWebhook.handler(({ context, input }) =>
      required(service).webhooks.trigger(context.userId, input),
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
    getWeixin: p.getWeixin.handler(({ context, input }) =>
      required(service).weixin.get(context.userId, input.scope),
    ),
    startWeixinLogin: p.startWeixinLogin.handler(({ context, input }) =>
      required(service).weixin.startLogin(context.userId, input.scope),
    ),
    checkWeixinLogin: p.checkWeixinLogin.handler(({ context, input }) =>
      required(service).weixin.checkLogin(
        context.userId,
        input.scope,
        input.ticket,
        input.pin,
      ),
    ),
    saveWeixin: p.saveWeixin.handler(({ context, input }) =>
      required(service).weixin.save(context.userId, input.scope, input.data),
    ),
    removeWeixin: p.removeWeixin.handler(({ context, input }) =>
      required(service).weixin.remove(context.userId, input.scope),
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
