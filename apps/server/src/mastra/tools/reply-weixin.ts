import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

const inputSchema = z.object({
  messageId: z.string(),
  text: z.string().optional(),
  attachments: z
    .array(
      z.object({
        path: z.string().describe('File path in the current thread workspace'),
        as: z
          .enum(['file', 'voice'])
          .optional()
          .describe(
            'Override automatic image/video/file delivery. Use voice for a playable Weixin voice message.',
          ),
      }),
    )
    .optional(),
});
export type WeixinReply = z.infer<typeof inputSchema>;
export function createWeixinReplyTool(
  send: (
    actor: string,
    reply: WeixinReply,
    signal: AbortSignal,
  ) => Promise<string>,
) {
  return createTool({
    id: 'reply_weixin',
    description:
      'Reply to the original Weixin private message. Use the incoming messageId with text, workspace attachments, or both. Audio defaults to a file; use as=voice for a voice message.',
    inputSchema,
    execute: async (reply, context) => {
      const signal = context?.abortSignal ?? new AbortController().signal;
      if (signal.aborted) return '用户中止了操作';
      const actor = context?.requestContext?.get('userId');
      if (typeof actor !== 'string') return '当前会话无法回复这条微信消息。';
      if (!reply.text?.trim() && !reply.attachments?.length)
        return '请填写回复正文或选择附件。';
      let onAbort: () => void;
      const aborted = new Promise<string>((resolve) => {
        onAbort = () => resolve('用户中止了操作');
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return await Promise.race([send(actor, reply, signal), aborted]);
      } finally {
        signal.removeEventListener('abort', onAbort!);
      }
    },
  });
}
