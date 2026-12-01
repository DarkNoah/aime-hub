import { createHash, randomBytes } from 'node:crypto';
import { hasWeixinMedia } from './weixin-media.js';
import { AgentChannels } from '@mastra/core/channels';
import type { Mastra } from '@mastra/core/mastra';
import {
  createWeixinAdapter,
  WeixinProtocolClient,
  type WeixinMessage,
  type MessageItem,
} from 'chat-adapter-weixin';
import type { ChannelMessage } from '@aime/shared/channels';

export const weixinOrigin = 'https://ilinkai.weixin.qq.com';
// iLink requires the supported protocol version prefix for third-party hosts.
const protocolVersion = '3.0.1/chat-sdk-weixin-0.1.4';
const appHeaders = {
  'iLink-App-Id': 'bot',
  'iLink-App-ClientVersion': String(0x030001),
};

export function weixinApiOrigin(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.weixin.qq.com') ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid Weixin API origin');
  return url.origin;
}

export async function weixinLoginQR() {
  // Tencent's current binding protocol uses POST. The community CLI uses an older GET flow.
  const res = await fetch(
    weixinOrigin + '/ilink/bot/get_bot_qrcode?bot_type=3',
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        ...appHeaders,
        'Content-Type': 'application/json',
        AuthorizationType: 'ilink_bot_token',
        'X-WECHAT-UIN': Buffer.from(
          String(randomBytes(4).readUInt32BE()),
        ).toString('base64'),
      },
      body: JSON.stringify({ local_token_list: [] }),
    },
  );
  if (!res.ok) throw new Error('Weixin QR request failed');
  const data = await res.json();
  if (
    typeof data.qrcode !== 'string' ||
    !data.qrcode ||
    typeof data.qrcode_img_content !== 'string' ||
    !data.qrcode_img_content
  )
    throw new Error('Invalid Weixin QR');
  return { code: data.qrcode as string, qr: data.qrcode_img_content as string };
}

export async function weixinLoginStatus(
  origin: string,
  code: string,
  pin?: string,
) {
  const url = new URL('/ilink/bot/get_qrcode_status', weixinApiOrigin(origin));
  url.searchParams.set('qrcode', code);
  if (pin) url.searchParams.set('verify_code', pin);
  const timeout = AbortSignal.timeout(35_000);
  try {
    const res = await fetch(url, {
      headers: appHeaders,
      redirect: 'error',
      signal: timeout,
    });
    if (!res.ok) throw new Error('Weixin login check failed');
    return (await res.json()) as {
      status: string;
      redirect_host?: string;
      baseurl?: string;
      bot_token?: string;
      ilink_bot_id?: string;
      ilink_user_id?: string;
    };
  } catch (error) {
    if (timeout.aborted) return { status: 'wait' };
    throw error;
  }
}

export type WeixinCredentials = {
  accountId: string;
  token: string;
  baseUrl: string;
};
export function protocolClient(
  credentials: WeixinCredentials,
  signal: AbortSignal,
) {
  return new WeixinProtocolClient({
    baseUrl: weixinApiOrigin(credentials.baseUrl),
    token: credentials.token,
    channelVersion: protocolVersion,
    fetchFn: (url, init) => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(appHeaders))
        headers.set(name, value);
      // v0.1.4 only forwards its own timeout signal for sendMessage.
      return fetch(url, {
        ...init,
        headers,
        redirect: 'error',
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
    },
  });
}

export async function sendWeixinItem(
  credentials: WeixinCredentials,
  recipient: string,
  contextToken: string,
  clientId: string,
  item: MessageItem,
  signal: AbortSignal,
) {
  await protocolClient(credentials, signal).sendMessage(
    {
      msg: {
        from_user_id: '',
        to_user_id: recipient,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [item],
      },
    },
    { timeoutMs: 15_000 },
  );
}

export type WeixinInboundMessage = ChannelMessage & {
  contextToken?: string;
  media: MessageItem[];
};

export async function pollWeixin(
  mastra: Mastra,
  credentials: WeixinCredentials,
  cursor: string,
  signal: AbortSignal,
) {
  const client = protocolClient(credentials, signal);
  const batch = await client.getUpdates({
    getUpdatesBuf: cursor,
    signal,
    timeoutMs: 35_000,
  });
  signal.throwIfAborted();
  if (batch.ret === -14 || batch.errcode === -14)
    return { expired: true } as const;
  if (batch.ret || batch.errcode) throw new Error('Weixin polling failed');
  const messages = (batch.msgs ?? []).filter(
    (raw) =>
      raw.message_type === 1 &&
      raw.from_user_id &&
      !raw.group_id &&
      raw.item_list?.some(
        (item) =>
          (item.type === 1 && item.text_item?.text?.trim()) ||
          hasWeixinMedia(item) ||
          !!item.voice_item?.text,
      ),
  );
  const incoming: WeixinInboundMessage[] = [];
  if (messages.length) {
    const adapter = createWeixinAdapter({
      ...credentials,
      polling: { enabled: false },
    });
    // Routing is independent of media decoding. Keep the original envelope for
    // per-attachment error reporting if the SDK rejects a malformed media key.
    const originalById = new Map<string, WeixinMessage>();
    const channels = new AgentChannels({
      adapters: { weixin: { adapter, typingStatus: false } },
      handlers: {
        onDirectMessage: async (_thread, msg) => {
          const raw = originalById.get(msg.id) ?? (msg.raw as WeixinMessage);
          const media = (raw?.item_list ?? []).filter(hasWeixinMedia);
          if (!msg.author.isBot && (msg.text.trim() || media.length))
            incoming.push({
              id: msg.id,
              senderId: msg.author.userId,
              text: msg.text.trim(),
              contextToken: raw?.context_token,
              media,
            });
        },
        onMention: false,
        onSubscribedMessage: false,
        onSlashCommand: false,
        onAction: false,
      },
      chatOptions: { logger: 'error' },
    });
    try {
      await channels.initialize(mastra);
      const sdk = channels.sdk;
      if (!sdk) throw new Error('Weixin channel failed to initialize');
      for (const raw of messages) {
        signal.throwIfAborted();
        let message;
        try {
          message = adapter.parseMessage(raw);
        } catch (error) {
          if (!raw.item_list?.some(hasWeixinMedia)) throw error;
          const routingItems = raw.item_list.map(
            ({ type, text_item, voice_item, ref_msg }) => ({
              type,
              text_item,
              ref_msg,
              voice_item: voice_item?.text
                ? { text: voice_item.text }
                : undefined,
            }),
          );
          message = adapter.parseMessage({
            ...raw,
            client_id:
              raw.client_id ??
              (raw.seq == null
                ? createHash('sha256').update(JSON.stringify(raw)).digest('hex')
                : undefined),
            item_list: routingItems,
          });
          originalById.set(message.id, raw);
        }
        // Intake deduplicates persisted messages; SDK-side deduplication could skip a replay.
        await sdk.processMessage(adapter, message.threadId, message, {
          deduplicate: false,
          propagateHandlerErrors: true,
        });
        originalById.delete(message.id);
      }
    } finally {
      await channels.sdk?.shutdown();
    }
  }
  return {
    expired: false,
    cursor: batch.get_updates_buf || cursor,
    messages: incoming,
  } as const;
}
