import type { DataSource, EntityManager } from 'typeorm';
import type { SecretBox } from '../../lib/secret-box.js';
import type { WeixinInboundMessage } from '../../mastra/channels/weixin.js';
import {
  acceptChannelMessage,
  type ChannelTargets,
  type NativeChannelTarget,
} from './targets.js';
import { saveWeixinAttachments, type WeixinWorkspace } from './weixin-files.js';
import type { WeixinReplies } from './weixin-replies.js';

const debounceSeconds = 3;
type Receipt = WeixinInboundMessage & { inputId: string };
type Batch = {
  id: string;
  connection_id: string;
  revision: string;
  sender_id: string;
  payloads: string[];
  external_bot_id: string;
};

function purpose(connectionId: string, revision: string, sender: string) {
  return JSON.stringify(['weixin-inbox', connectionId, revision, sender]);
}

export class WeixinInbox {
  constructor(
    private db: DataSource,
    private secrets: SecretBox,
    private targets: ChannelTargets,
    private replies: WeixinReplies,
    private threads: WeixinWorkspace,
  ) {}

  /** Commit original receipts and their encrypted payloads together before advancing the cursor. */
  async enqueue(
    connectionId: string,
    revision: string,
    lease: string,
    messages: WeixinInboundMessage[],
  ) {
    if (!messages.length) return;
    await this.db.transaction(async (db) => {
      const [connection] = await db.query(
        `SELECT c.external_bot_id,c.sender_ids FROM channel_connections c
        JOIN weixin_channel_poll p ON p.connection_id=c.id WHERE c.id=$1 AND c.revision=$2 AND
        c.provider='weixin' AND c.enabled AND p.lease=$3 FOR UPDATE OF c,p`,
        [connectionId, revision, lease],
      );
      if (!connection) return;
      const bySender = new Map<string, string[]>();
      for (const message of messages) {
        if (!connection.sender_ids.includes(message.senderId)) continue;
        const inputId = await acceptChannelMessage(
          db,
          connectionId,
          connection.external_bot_id,
          message.id,
          message.senderId,
        );
        if (!inputId) continue;
        const sender = message.senderId;
        const payload = this.secrets.seal(
          JSON.stringify({ ...message, inputId }),
          purpose(connectionId, revision, sender),
        );
        const group = bySender.get(sender);
        if (group) group.push(payload);
        else bySender.set(sender, [payload]);
      }
      for (const [sender, payloads] of bySender) {
        // The connection lock serializes intake and delivery. An elapsed window
        // stays closed even if its worker is busy, restarting, or retrying.
        await db.query(
          `WITH appended AS (
          UPDATE weixin_channel_batches SET payloads=payloads || $4::text[], due_at=statement_timestamp()+$5*interval '1 second'
          WHERE connection_id=$1 AND revision=$2 AND sender_id=$3 AND due_at>statement_timestamp() RETURNING id)
          INSERT INTO weixin_channel_batches(connection_id,revision,sender_id,payloads,due_at)
          SELECT $1,$2,$3,$4,statement_timestamp()+$5*interval '1 second' WHERE NOT EXISTS(SELECT 1 FROM appended)`,
          [connectionId, revision, sender, payloads, debounceSeconds],
        );
      }
    });
  }

  async flushOne(signal: AbortSignal): Promise<boolean> {
    let claimedId: string | undefined;
    try {
      return await this.db.transaction(async (db) => {
        signal.throwIfAborted();
        const [batch]: Batch[] =
          await db.query(`SELECT b.*,c.external_bot_id FROM weixin_channel_batches b
          JOIN channel_connections c ON c.id=b.connection_id
          WHERE b.due_at<=now() AND b.retry_at<=now() AND NOT EXISTS (
            SELECT 1 FROM weixin_channel_batches prior WHERE prior.connection_id=b.connection_id
              AND prior.revision=b.revision AND prior.sender_id=b.sender_id AND prior.id<b.id)
          ORDER BY b.due_at,b.id LIMIT 1 FOR UPDATE OF c,b SKIP LOCKED`);
        if (!batch) return false;
        claimedId = batch.id;
        const receipts: Receipt[] = batch.payloads.map((sealed) =>
          JSON.parse(
            this.secrets.open(
              sealed,
              purpose(batch.connection_id, batch.revision, batch.sender_id),
            ),
          ),
        );
        const first = receipts[0];
        await this.targets.deliverInTransaction(
          db,
          {
            id: batch.connection_id,
            revision: batch.revision,
            provider: 'weixin',
            displayName: '微信频道',
            roomDelivery: 'bot-thread',
          },
          first,
          {
            inputId: first.inputId,
            formatBody: (target, actor) =>
              this.body(db, batch, receipts, target, actor, signal),
          },
        );
        await db.query('DELETE FROM weixin_channel_batches WHERE id=$1', [
          batch.id,
        ]);
        return true;
      });
    } catch (error) {
      if (!claimedId || signal.aborted) throw error;
      // Preserve the original due_at and input IDs. Later messages start a new batch.
      await this.db.query(
        "UPDATE weixin_channel_batches SET retry_at=now()+interval '10 seconds' WHERE id=$1",
        [claimedId],
      );
      return true;
    }
  }

  private async body(
    db: EntityManager,
    batch: Batch,
    receipts: Receipt[],
    target: NativeChannelTarget,
    actor: string,
    signal: AbortSignal,
  ) {
    const latest = receipts
      .slice()
      .reverse()
      .find((message) => !!message.contextToken);
    const sections: string[] = [];
    let instructions = latest
      ? `回复原发件人请调用 reply_weixin，传入 messageId=${latest.inputId}，可提供 text（回复正文）或 attachments（工作区附件），也可同时提供。`
      : '这批私信缺少微信回复凭据，请等对方发来新消息后再回复。';
    if (target.type === 'room')
      instructions +=
        '这是一条私信。仅在聊天室成员需要知晓时，用 send_message 单独说明相关事项。';
    if (receipts.length > 1)
      instructions += `以下 ${receipts.length} 条私信来自同一发送者，按接收顺序排列。请结合上下文统一回复；要单独回复某条时使用该条的编号。`;
    sections.push(instructions);
    for (const [index, receipt] of receipts.entries()) {
      signal.throwIfAborted();
      if (receipt.contextToken)
        await this.replies.record(
          db,
          batch.connection_id,
          target,
          receipt.inputId,
          {
            accountId: batch.external_bot_id,
            senderId: receipt.senderId,
            contextToken: receipt.contextToken,
          },
        );
      const paths = await saveWeixinAttachments(
        this.threads,
        actor,
        target.id,
        receipt.inputId,
        receipt.media,
        signal,
      );
      const header =
        receipts.length === 1
          ? ''
          : `第 ${index + 1} 条${receipt.contextToken ? ' · messageId=' + receipt.inputId : ''}\n`;
      const attachments = paths.length
        ? '微信附件（工作区）：\n' + paths.join('\n') + '\n\n'
        : '';
      sections.push(`${header}${attachments}微信用户消息：\n${receipt.text}`);
    }
    signal.throwIfAborted();
    return sections.join('\n\n');
  }
}
