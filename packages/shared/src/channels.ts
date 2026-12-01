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

export const telegramSettingsSchema = z.object({
  enabled: z.boolean(),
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
  target: channelTargetSchema.default({ type: 'room' }),
});
export type TelegramSettings = z.infer<typeof telegramSettingsSchema>;
export type TelegramConnection = Omit<TelegramSettings, 'botToken'> & {
  id: string;
  webhookPath: string;
};
