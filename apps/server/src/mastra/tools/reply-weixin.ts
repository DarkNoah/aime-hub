import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

export function createWeixinReplyTool(
  send: (
    actor: string,
    messageId: string,
    text: string,
    signal: AbortSignal,
  ) => Promise<string>,
) {
  return createTool({
    id: 'reply_weixin',
    description:
      'Reply to the original Weixin private message. Use its messageId from the incoming message header and the plain text to send. Use this for replies intended for the Weixin user.',
    inputSchema: z.object({ messageId: z.string(), text: z.string() }),
    execute: async ({ messageId, text }, context) => {
      const signal = context?.abortSignal ?? new AbortController().signal;
      if (signal.aborted) return '用户中止了操作';
      const actor = context?.requestContext?.get('userId');
      if (typeof actor !== 'string') return '当前会话无法回复这条微信消息。';
      if (!text.trim()) return '请填写微信回复正文。';
      let onAbort: () => void;
      const aborted = new Promise<string>((resolve) => {
        onAbort = () => resolve('用户中止了操作');
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return await Promise.race([
          send(actor, messageId, text.trim(), signal),
          aborted,
        ]);
      } finally {
        signal.removeEventListener('abort', onAbort!);
      }
    },
  });
}
