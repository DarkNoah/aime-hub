import { type } from '@orpc/contract';
import { z } from 'zod';
import {
  channelScopeSchema,
  channelTargetSchema,
  telegramSettingsSchema,
  type TelegramConnection,
} from '../channels.js';
import { procedure } from './base.js';

const scoped = z.object({ scope: channelScopeSchema });
const scopedConnection = scoped.extend({ connectionId: z.uuid() });
export const channelsContract = {
  get: procedure.input(scoped).output(type<TelegramConnection | null>()),
  threads: procedure
    .input(scoped)
    .output(type<{ id: string; title: string }[]>()),
  getTarget: procedure.input(scopedConnection).output(channelTargetSchema),
  setTarget: procedure
    .input(scopedConnection.extend({ target: channelTargetSchema }))
    .output(channelTargetSchema),
  saveTelegram: procedure
    .input(scoped.extend({ data: telegramSettingsSchema }))
    .output(type<TelegramConnection>()),
  registerTelegram: procedure.input(scoped).output(type<void>()),
  removeTelegram: procedure.input(scoped).output(type<void>()),
};
