import { createHash, randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { ORPCError } from '@orpc/server';
import type { SecretBox } from '../../lib/secret-box.js';
import { sendWeixinText } from '../../mastra/channels/weixin.js';
import { createWeixinReplyTool } from '../../mastra/tools/reply-weixin.js';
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

  async tools(target: ChannelReplyTarget): Promise<ToolsInput> {
    const [connection] = await this.runtimeDb.query(
      `SELECT c.id, c.thread_id, c.revision FROM channel_connections c
      JOIN weixin_channel_poll p ON p.connection_id=c.id WHERE c.provider='weixin'
      AND c.scope_key=$1 AND c.target=$2 AND c.enabled AND NOT p.needs_login
      AND ($2 <> 'room' OR EXISTS (SELECT 1 FROM group_chat_agents a
        WHERE a.thread_id=$3 AND a.role='bot' AND a.enabled AND NOT a.deleting))`,
      [target.scopeKey, target.type, target.id],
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
    return {
      reply_weixin: createWeixinReplyTool((actor, messageId, text, signal) =>
        this.send(connection.id, target, actor, messageId, text, signal),
      ),
    };
  }

  private async send(
    connectionId: string,
    target: ChannelReplyTarget,
    actor: string,
    messageId: string,
    text: string,
    signal: AbortSignal,
  ) {
    const hash = createHash('sha256').update(text).digest('hex');
    const denied =
      '当前会话无法回复这条微信消息。请检查消息编号、渠道账号和触发目标。';
    try {
      await this.targets.managedScope(actor, target.scopeKey);
    } catch (error) {
      if (error instanceof ORPCError && [403, 404].includes(error.status))
        return denied;
      throw error;
    }
    const claim = await this.db.transaction(async (db) => {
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
      const credentials = {
        ...JSON.parse(this.secrets.open(row.credential, row.id)),
        accountId: context.accountId,
      };
      signal.throwIfAborted();
      const reserved = await db.query(
        `INSERT INTO weixin_reply_attempts(message_id,content_hash) VALUES ($1,$2)
        ON CONFLICT DO NOTHING RETURNING message_id`,
        [messageId, hash],
      );
      if (!reserved.length) {
        const [prior] = await db.query(
          'SELECT sent FROM weixin_reply_attempts WHERE message_id=$1 AND content_hash=$2',
          [messageId, hash],
        );
        return prior?.sent
          ? '这条回复已发送到微信。'
          : '这条回复已尝试发送，结果尚未确认，请勿重复发送。';
      }
      return { credentials, context };
    });
    if (typeof claim === 'string') return claim;
    const release = () =>
      this.db.query(
        'DELETE FROM weixin_reply_attempts WHERE message_id=$1 AND content_hash=$2',
        [messageId, hash],
      );
    if (signal.aborted) {
      await release();
      return '用户中止了操作';
    }
    try {
      await sendWeixinText(
        claim.credentials,
        claim.context.senderId,
        claim.context.contextToken,
        randomUUID(),
        text,
        signal,
      );
    } catch (error) {
      // Only an explicit iLink business error confirms the request was refused.
      if (
        error instanceof Error &&
        error.message.startsWith('sendMessage failed: ret=')
      ) {
        await release();
        return '微信拒绝了这条回复，请检查渠道登录状态或请对方再发一条私信。';
      }
      return signal.aborted
        ? '用户中止了操作'
        : '微信发送结果未确认，请勿重复发送。';
    }
    await this.db.query(
      'UPDATE weixin_reply_attempts SET sent=true WHERE message_id=$1 AND content_hash=$2',
      [messageId, hash],
    );
    return '已发送到微信。';
  }
}
