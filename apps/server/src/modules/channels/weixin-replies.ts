import { createHash, randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { ORPCError } from '@orpc/server';
import type { SecretBox } from '../../lib/secret-box.js';
import { ThreadError } from '../threads/errors.js';
import type { MessageItem } from 'chat-adapter-weixin';
import { readReplyFile, type WeixinWorkspace } from './weixin-files.js';
import { uploadWeixinAttachment } from '../../mastra/channels/weixin-media.js';
import {
  protocolClient,
  sendWeixinItem,
  weixinApiOrigin,
  type WeixinCredentials,
} from '../../mastra/channels/weixin.js';
import {
  createWeixinReplyTool,
  type WeixinReply,
} from '../../mastra/tools/reply-weixin.js';
import {
  nextChannelThreadId,
  type ChannelReplyTarget,
  type ChannelTargets,
  type NativeChannelTarget,
} from './targets.js';
import type { ToolsInput } from '@mastra/core/agent';

type ReplyContext = {
  accountId: string;
  senderId: string;
  contextToken: string;
};

export class WeixinReplies {
  constructor(
    private db: DataSource,
    private secrets: SecretBox,
    private targets: ChannelTargets,
    private runtimeDb: DataSource,
    private threads: WeixinWorkspace,
  ) {}

  async record(
    db: EntityManager,
    connectionId: string,
    target: NativeChannelTarget,
    messageId: string,
    context: ReplyContext,
  ) {
    const sealed = this.secrets.seal(
      JSON.stringify(context),
      `reply:${connectionId}:${messageId}`,
    );
    await db.query(
      `INSERT INTO weixin_channel_replies(message_id,connection_id,target,target_id,context)
      VALUES ($1,$2,$3,$4,$5)`,
      [messageId, connectionId, target.type, target.id, sealed],
    );
  }

  private credentials(row: {
    id: string;
    credential: string;
    external_bot_id: string;
  }): WeixinCredentials | undefined {
    try {
      const { token, baseUrl } = JSON.parse(
        this.secrets.open(row.credential, row.id),
      );
      if (
        typeof token === 'string' &&
        token.trim() &&
        row.external_bot_id.trim()
      )
        return {
          token,
          baseUrl: weixinApiOrigin(baseUrl),
          accountId: row.external_bot_id,
        };
    } catch {
      // An unreadable or incomplete saved binding requires a new login.
    }
  }

  private async canManage(actor: string, scopeKey: string) {
    try {
      await this.targets.managedScope(actor, scopeKey);
      return true;
    } catch (error) {
      if (
        (error instanceof ORPCError || error instanceof ThreadError) &&
        [403, 404].includes(error.status)
      )
        return false;
      throw error;
    }
  }

  async tools(
    target: ChannelReplyTarget,
    actor: string,
    worker: AbortSignal,
  ): Promise<ToolsInput> {
    const [connection] = await this.runtimeDb.query(
      `SELECT c.id,c.thread_id,c.revision,c.external_bot_id,c.credential FROM channel_connections c
      JOIN users u ON u.id=c.actor_id
      JOIN weixin_channel_poll p ON p.connection_id=c.id WHERE c.provider='weixin'
      AND c.scope_key=$1 AND c.target=$2 AND c.enabled AND NOT p.needs_login
      AND c.actor_id=$4 AND NOT COALESCE(u.banned,false) AND cardinality(c.sender_ids)>0
      AND ($2 <> 'room' OR EXISTS (SELECT 1 FROM group_chat_agents a
        WHERE a.thread_id=$3 AND a.role='bot' AND a.enabled AND NOT a.deleting))`,
      [target.scopeKey, target.type, target.id, actor],
    );
    if (!connection) return {};
    // The first native run can open while delivery is committing its newly created thread ID.
    if (
      target.type === 'thread' &&
      target.id !== connection.thread_id &&
      target.id !==
        nextChannelThreadId(
          connection.id,
          connection.revision,
          connection.thread_id,
        )
    )
      return {};
    if (
      !this.credentials(connection) ||
      !(await this.canManage(actor, target.scopeKey)) ||
      worker.aborted
    )
      return {};
    return {
      reply_weixin: createWeixinReplyTool((caller, reply, signal) =>
        worker.aborted
          ? Promise.resolve('微信渠道已停止。')
          : this.send(
              connection.id,
              target,
              caller,
              reply,
              AbortSignal.any([signal, worker]),
            ),
      ),
    };
  }

  private async authorize(
    connectionId: string,
    target: ChannelReplyTarget,
    actor: string,
    messageId: string,
    signal: AbortSignal,
  ) {
    const denied =
      '当前会话无法回复这条微信消息。请检查消息编号、渠道账号和触发目标。';
    if (!(await this.canManage(actor, target.scopeKey))) return denied;
    return this.db.transaction(async (db) => {
      // The agent may start during admission. Wait for that delivery to commit, then
      // read the receipt in a fresh statement snapshot, including its actual target.
      await db.query(
        'SELECT id FROM channel_connections WHERE id=$1 FOR SHARE',
        [connectionId],
      );
      const [row] = await db.query(
        `SELECT c.id,c.credential,c.external_bot_id,c.sender_ids,r.context
        FROM weixin_channel_replies r JOIN channel_connections c ON c.id=r.connection_id
        JOIN weixin_channel_poll p ON p.connection_id=c.id JOIN users u ON u.id=c.actor_id
        WHERE r.message_id=$1 AND r.target=$2 AND r.target_id=$3 AND c.scope_key=$4
        AND c.provider='weixin' AND c.target=r.target AND (c.target='room' OR c.thread_id=r.target_id)
        AND c.enabled AND NOT p.needs_login AND c.actor_id=$5 AND NOT COALESCE(u.banned,false)
        AND c.id=$6`,
        [
          messageId,
          target.type,
          target.id,
          target.scopeKey,
          actor,
          connectionId,
        ],
      );
      if (!row) return denied;
      const context: ReplyContext = JSON.parse(
        this.secrets.open(row.context, `reply:${row.id}:${messageId}`),
      );
      if (
        context.accountId !== row.external_bot_id ||
        !row.sender_ids.includes(context.senderId)
      )
        return denied;
      const credentials = this.credentials(row);
      if (!credentials) return denied;
      signal.throwIfAborted();
      return { credentials, context };
    });
  }

  private async send(
    connectionId: string,
    target: ChannelReplyTarget,
    actor: string,
    reply: WeixinReply,
    signal: AbortSignal,
  ) {
    const { messageId } = reply;
    const route = () =>
      this.authorize(connectionId, target, actor, messageId, signal);
    const initial = await route();
    if (typeof initial === 'string') return initial;
    const text = reply.text?.trim();
    const parts: (
      { text: string } | { path: string; as?: 'file' | 'voice' }
    )[] = [...(text ? [{ text }] : []), ...(reply.attachments ?? [])];
    let completed = 0;
    for (const part of parts) {
      signal.throwIfAborted();
      const current = completed ? await route() : initial;
      if (typeof current === 'string') return current;
      let hash: string;
      let prepare: () => Promise<MessageItem>;
      if ('text' in part) {
        // Keep the receipt keys of replies sent before attachments were supported.
        hash = createHash('sha256').update(part.text).digest('hex');
        prepare = async () => ({ type: 1, text_item: { text: part.text } });
      } else {
        let file: Awaited<ReturnType<typeof readReplyFile>>;
        try {
          file = await readReplyFile(
            this.threads,
            actor,
            target.id,
            part.path,
            signal,
          );
        } catch {
          return signal.aborted
            ? '用户中止了操作'
            : `已完成 ${completed}/${parts.length} 项，附件读取失败：${part.path}。请检查当前工作区的文件路径和大小。`;
        }
        hash = createHash('sha256')
          .update(JSON.stringify(['attachment', part.as ?? 'auto', file.name]))
          .update(file.data)
          .digest('hex');
        prepare = () =>
          uploadWeixinAttachment(
            protocolClient(current.credentials, signal),
            current.context.senderId,
            file.name,
            file.data,
            part.as,
            signal,
          );
      }
      const result = await this.sendPart(
        messageId,
        hash,
        current,
        prepare,
        signal,
        'path' in part ? route : undefined,
      );
      if (!result.ok)
        return parts.length > 1
          ? `已完成 ${completed}/${parts.length} 项。${result.message}`
          : result.message;
      completed++;
    }
    return parts.length > 1
      ? `已发送到微信，共 ${completed} 项。`
      : '已发送到微信。';
  }

  private async sendPart(
    messageId: string,
    hash: string,
    route: { credentials: WeixinCredentials; context: ReplyContext },
    prepare: () => Promise<MessageItem>,
    signal: AbortSignal,
    refresh?: () => ReturnType<WeixinReplies['authorize']>,
  ) {
    const key = [messageId, hash];
    const previous = async () => {
      const [row] = await this.db.query(
        'SELECT sent FROM weixin_reply_attempts WHERE message_id=$1 AND content_hash=$2',
        key,
      );
      return (
        row && {
          ok: row.sent as boolean,
          message: row.sent
            ? '已发送到微信。'
            : '这条回复已尝试发送，结果尚未确认，请勿重复发送。',
        }
      );
    };
    const prior = await previous();
    if (prior) return prior;
    let item: MessageItem;
    try {
      signal.throwIfAborted();
      item = await prepare();
    } catch {
      return {
        ok: false,
        message: signal.aborted
          ? '用户中止了操作'
          : '微信附件准备或上传失败。本项可以重试；语音也可以按文件发送。',
      };
    }
    if (refresh) {
      const updated = await refresh();
      if (typeof updated === 'string') return { ok: false, message: updated };
      route = updated;
    }
    signal.throwIfAborted();
    // Reserve immediately before the external send. A failed or interrupted
    // CDN upload has no recipient-visible effect and can always be retried.
    const reserved = await this.db.query(
      `INSERT INTO weixin_reply_attempts(message_id,content_hash) VALUES ($1,$2)
      ON CONFLICT DO NOTHING RETURNING message_id`,
      key,
    );
    if (!reserved.length)
      return (
        (await previous()) ?? { ok: false, message: '发送状态已变化，请重试。' }
      );
    const release = () =>
      this.db.query(
        'DELETE FROM weixin_reply_attempts WHERE message_id=$1 AND content_hash=$2',
        key,
      );
    if (signal.aborted) {
      await release();
      return { ok: false, message: '用户中止了操作' };
    }
    try {
      await sendWeixinItem(
        route.credentials,
        route.context.senderId,
        route.context.contextToken,
        randomUUID(),
        item,
        signal,
      );
    } catch (error) {
      const refused =
        error instanceof Error &&
        error.message.startsWith('sendMessage failed: ret=');
      if (refused) await release();
      const message = signal.aborted
        ? '用户中止了操作'
        : refused
          ? '微信拒绝了这条回复，请检查渠道登录状态或请对方再发一条私信。'
          : '微信发送结果未确认，请勿重复发送。';
      return { ok: false, message };
    }
    await this.db.query(
      'UPDATE weixin_reply_attempts SET sent=true WHERE message_id=$1 AND content_hash=$2',
      key,
    );
    return { ok: true, message: '已发送到微信。' };
  }
}
