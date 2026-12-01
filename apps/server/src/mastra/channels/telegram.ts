import { createHmac, timingSafeEqual } from 'node:crypto';
import { AgentChannels, type ChannelHandler } from '@mastra/core/channels';
import type { Mastra } from '@mastra/core/mastra';
import { createTelegramAdapter } from '@chat-adapter/telegram';

export type ChannelMessage = { id: string; text: string; senderId: string };

export function telegramWebhookPath(id: string) {
  return `/api/channels/telegram/${id}/webhook`;
}

function webhookSecret(id: string, token: string) {
  return createHmac('sha256', token)
    .update(`telegram-webhook:${id}`)
    .digest('hex');
}

async function telegramRequest(
  token: string,
  method: 'getMe' | 'setWebhook',
  body: Record<string, unknown>,
) {
  const response = await fetch(
    `https://api.telegram.org/bot${token}/${method}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) throw new Error('Telegram request failed');
  const payload = await response.json();
  if (payload.ok !== true) throw new Error('Telegram request failed');
  return payload.result;
}

export async function verifyTelegramToken(token: string) {
  const bot = await telegramRequest(token, 'getMe', {});
  if (!bot?.is_bot || String(bot.id) !== token.split(':')[0])
    throw new Error('Invalid Telegram bot');
}

export async function registerTelegramWebhook(
  id: string,
  token: string,
  origin: string,
) {
  await telegramRequest(token, 'setWebhook', {
    url: new URL(telegramWebhookPath(id), origin).href,
    secret_token: webhookSecret(id, token),
    allowed_updates: ['message'],
  });
}

/** Receive through the official Mastra channel, dispatch through the application's native chat services. */
export async function receiveTelegram(
  mastra: Mastra,
  connection: {
    id: string;
    token: string;
    senderIds: string[];
    enabled?: boolean;
  },
  request: Request,
  deliver: (message: ChannelMessage) => Promise<void>,
) {
  const secret = webhookSecret(connection.id, connection.token);
  const provided = Buffer.from(
    request.headers.get('x-telegram-bot-api-secret-token') ?? '',
  );
  if (
    provided.length !== secret.length ||
    !timingSafeEqual(provided, Buffer.from(secret))
  )
    return new Response(null, { status: 403 });
  // Acknowledge paused updates so Telegram does not replay them after re-enabling.
  if (connection.enabled === false) return new Response(null, { status: 200 });

  const onMessage: ChannelHandler = async (_thread, message) => {
    if (message.author.isBot || !message.text.trim()) return;
    await deliver({
      id: message.id,
      text: message.text.trim(),
      senderId: message.author.userId,
    });
  };
  // Each delivery owns its SDK dedupe state. A failed native dispatch can therefore
  // be retried by Telegram. Successful deliveries are deduplicated in Postgres.
  const channels = new AgentChannels({
    adapters: {
      telegram: createTelegramAdapter({
        mode: 'webhook',
        botToken: connection.token,
        // Resolve this bot's username with getMe, even on hosts with a global bot configured.
        userName: '',
        mentionOnReply: false,
        secretToken: secret,
        allowedUserIds: connection.senderIds,
      }),
    },
    handlers: {
      onDirectMessage: onMessage,
      onMention: onMessage,
      onSubscribedMessage: false,
      onSlashCommand: false,
      onAction: false,
    },
    chatOptions: { logger: 'error' },
  });
  const pending: Promise<unknown>[] = [];
  const options = {
    propagateHandlerErrors: true,
    waitUntil: (task: Promise<unknown>) => {
      pending.push(task);
    },
  };
  try {
    await channels.initialize(mastra);
    const response = await channels.handleWebhookEvent(
      'telegram',
      request,
      options,
    );
    await Promise.all(pending);
    return response;
  } finally {
    await channels.sdk?.shutdown();
  }
}
