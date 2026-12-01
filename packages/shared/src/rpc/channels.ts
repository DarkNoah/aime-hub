import { type } from '@orpc/contract';
import { z } from 'zod';
import {
  channelScopeSchema,
  telegramSettingsSchema,
  type TelegramConnection,
} from '../channels.js';
import { procedure } from './base.js';

const scoped = z.object({ scope: channelScopeSchema });
export const channelsContract = {
  get: procedure.input(scoped).output(type<TelegramConnection | null>()),
  threads: procedure
    .input(scoped)
    .output(type<{ id: string; title: string }[]>()),
  saveTelegram: procedure
    .input(scoped.extend({ data: telegramSettingsSchema }))
    .output(type<TelegramConnection>()),
  registerTelegram: procedure.input(scoped).output(type<void>()),
  removeTelegram: procedure.input(scoped).output(type<void>()),
};
