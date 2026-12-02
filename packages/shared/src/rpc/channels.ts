import { type } from '@orpc/contract';
import { z } from 'zod';
import {
  channelScopeSchema,
  channelTargetSchema,
  telegramSettingsSchema,
  weixinSettingsSchema,
  webhookSettingsSchema,
  type WebhookConnection,
  type WeixinConnection,
  type WeixinLoginStatus,
  type TelegramConnection,
} from '../channels.js';
import { procedure } from './base.js';

const scoped = z.object({ scope: channelScopeSchema });
const scopedConnection = scoped.extend({ connectionId: z.uuid() });
export const channelsContract = {
  get: procedure.input(scoped).output(type<TelegramConnection | null>()),
  getWebhook: procedure.input(scoped).output(type<WebhookConnection | null>()),
  saveWebhook: procedure
    .input(scoped.extend({ data: webhookSettingsSchema }))
    .output(type<WebhookConnection>()),
  removeWebhook: procedure.input(scoped).output(type<void>()),
  threads: procedure
    .input(scoped)
    .output(type<{ id: string; title: string }[]>()),
  getTarget: procedure.input(scopedConnection).output(channelTargetSchema),
  setTarget: procedure
    .input(scopedConnection.extend({ target: channelTargetSchema }))
    .output(channelTargetSchema),
  getWeixin: procedure.input(scoped).output(type<WeixinConnection | null>()),
  startWeixinLogin: procedure
    .input(scoped)
    .output(type<{ qr: string; ticket: string }>()),
  checkWeixinLogin: procedure
    .input(
      scoped.extend({
        ticket: z.string().max(16_384),
        pin: z.string().max(16).optional(),
      }),
    )
    .output(type<WeixinLoginStatus>()),
  saveWeixin: procedure
    .input(scoped.extend({ data: weixinSettingsSchema }))
    .output(type<WeixinConnection>()),
  removeWeixin: procedure.input(scoped).output(type<void>()),
  saveTelegram: procedure
    .input(scoped.extend({ data: telegramSettingsSchema }))
    .output(type<TelegramConnection>()),
  registerTelegram: procedure.input(scoped).output(type<void>()),
  removeTelegram: procedure.input(scoped).output(type<void>()),
};
