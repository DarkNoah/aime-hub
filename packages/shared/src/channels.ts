import { z } from 'zod';
import { groupChatScopeSchema } from './group-chats.js';

export const channelScopeSchema = groupChatScopeSchema;
export type ChannelScope = z.infer<typeof channelScopeSchema>;

export const channelTargetSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('room') }),
  z.object({
    type: z.literal('thread'),
    threadId: z.string().length(16).optional(),
  }),
]);

export type ChannelTarget = z.infer<typeof channelTargetSchema>;
export const defaultChannelTarget = {
  type: 'room',
} as const satisfies ChannelTarget;

export function sameChannelTarget(first: ChannelTarget, second: ChannelTarget) {
  return first.type === 'room'
    ? second.type === 'room'
    : second.type === 'thread' && first.threadId === second.threadId;
}

export const channelSettingsSchema = z.object({
  enabled: z.boolean(),
  target: channelTargetSchema.default(defaultChannelTarget),
  additionalPrompt: z.string().trim().max(4000).optional(),
});
export type ChannelSettings = z.infer<typeof channelSettingsSchema>;
export type ChannelConnection<
  Settings extends ChannelSettings = ChannelSettings,
> = Settings & { id: string };

export type ChannelMessage = { id: string; text: string; senderId: string };

export const webhookPathPrefix = '/api/channels/webhook/';
export const webhookEndpointIdSchema = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const webhookSettingsSchema = channelSettingsSchema.extend({
  name: z.string().trim().max(80).optional(),
  secret: z
    .string()
    .trim()
    .min(16)
    .max(256)
    .regex(/^[!-~]+$/)
    .optional(),
});
export type WebhookSettings = z.infer<typeof webhookSettingsSchema>;
export const webhookConnectionSchema = channelSettingsSchema.extend({
  id: z.uuid(),
  name: z.string(),
  webhookPath: z.string(),
});
export type WebhookConnection = z.infer<typeof webhookConnectionSchema>;

export const telegramSettingsSchema = channelSettingsSchema.extend({
  botToken: z
    .string()
    .trim()
    .regex(/^\d+:[\w-]+$/)
    .max(256)
    .optional(),
  senderIds: z
    .array(
      z
        .string()
        .trim()
        .regex(/^[1-9]\d{0,19}$/),
    )
    .min(1)
    .max(100),
});
export type TelegramSettings = z.infer<typeof telegramSettingsSchema>;
export type TelegramConnection = ChannelConnection<
  Omit<TelegramSettings, 'botToken'>
> & {
  webhookPath: string;
};

export const weixinSettingsSchema = channelSettingsSchema.extend({
  binding: z.string().max(16_384).optional(),
});
export type WeixinSettings = z.infer<typeof weixinSettingsSchema>;
export type WeixinConnection = ChannelConnection & {
  accountId: string;
  needsLogin: boolean;
};
export type WeixinLoginStatus =
  | { status: 'waiting' | 'scanned' | 'pin'; ticket: string }
  | { status: 'expired' }
  | { status: 'confirmed'; accountId: string; binding: string };
