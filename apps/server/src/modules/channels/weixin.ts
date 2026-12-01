import { randomUUID } from 'node:crypto';
import { ORPCError } from '@orpc/server';
import type { Mastra } from '@mastra/core/mastra';
import type { DataSource } from 'typeorm';
import type {
  ChannelScope,
  WeixinConnection,
  WeixinLoginStatus,
  WeixinSettings,
} from '@aime/shared/channels';
import { SecretBox } from '../../lib/secret-box.js';
import { saveWeixinAttachments, type WeixinWorkspace } from './weixin-files.js';
import { WeixinReplies } from './weixin-replies.js';
import {
  pollWeixin,
  weixinApiOrigin,
  weixinLoginQR,
  weixinLoginStatus,
  weixinOrigin,
  type WeixinCredentials,
} from '../../mastra/channels/weixin.js';
import {
  ChannelTargets,
  readChannelTarget,
  type StoredTarget,
} from './targets.js';

type Login = { code: string; origin: string; expires: number };
type Binding = WeixinCredentials & { sender: string; expires: number };
type Row = StoredTarget & {
  id: string;
  actor_id: string;
  external_bot_id: string;
  enabled: boolean;
  needs_login: boolean;
  credential: string;
  sender_ids: string[];
};
function publicView(row: Row): WeixinConnection {
  return {
    id: row.id,
    enabled: row.enabled,
    accountId: row.external_bot_id,
    target: readChannelTarget(row),
    needsLogin: row.needs_login,
  };
}

export class WeixinChannels {
  readonly replies: WeixinReplies;
  constructor(
    private db: DataSource,
    private targets: ChannelTargets,
    private secrets: SecretBox,
    private mastra: Mastra,
    private threads: WeixinWorkspace,
    runtimeDb: DataSource = db,
  ) {
    this.replies = new WeixinReplies(db, secrets, targets, runtimeDb, threads);
  }

  private async loginContext(actor: string, scope: ChannelScope) {
    const key = await this.targets.managedScopeKey(actor, scope);
    return JSON.stringify([actor, key]);
  }

  private unpack<T extends { expires: number }>(
    ticket: string,
    context: string,
  ): T {
    try {
      const data: T = JSON.parse(this.secrets.open(ticket, context));
      if (data.expires > Date.now()) return data;
    } catch {
      /* Expired and invalid tickets both require a fresh scan. */
    }
    throw new ORPCError('WEIXIN_LOGIN_EXPIRED', { status: 410 });
  }

  async startLogin(actor: string, scope: ChannelScope) {
    const context = await this.loginContext(actor, scope);
    try {
      const { code, qr } = await weixinLoginQR();
      const login: Login = {
        code,
        origin: weixinOrigin,
        expires: Date.now() + 8 * 60_000,
      };
      return {
        qr,
        ticket: this.secrets.seal(JSON.stringify(login), 'login:' + context),
      };
    } catch {
      throw new ORPCError('BAD_GATEWAY');
    }
  }

  async checkLogin(
    actor: string,
    scope: ChannelScope,
    ticket: string,
    pin?: string,
  ): Promise<WeixinLoginStatus> {
    const context = await this.loginContext(actor, scope);
    const login = this.unpack<Login>(ticket, 'login:' + context);
    try {
      const result = await weixinLoginStatus(login.origin, login.code, pin);
      switch (result.status) {
        case 'wait':
          return { status: 'waiting', ticket };
        case 'scaned':
          return { status: 'scanned', ticket };
        case 'need_verifycode':
        case 'confirmed_but_need_verifycode':
          return { status: 'pin', ticket };
        case 'scaned_but_redirect':
          login.origin = weixinApiOrigin('https://' + result.redirect_host);
          return {
            status: 'scanned',
            ticket: this.secrets.seal(
              JSON.stringify(login),
              'login:' + context,
            ),
          };
        case 'expired':
        case 'verify_code_blocked':
          return { status: 'expired' };
        case 'confirmed': {
          if (
            !result.bot_token ||
            !result.ilink_bot_id ||
            !result.ilink_user_id
          )
            throw new Error('Incomplete Weixin binding');
          const binding: Binding = {
            accountId: result.ilink_bot_id,
            token: result.bot_token,
            sender: result.ilink_user_id,
            baseUrl: weixinApiOrigin(result.baseurl || login.origin),
            expires: Date.now() + 10 * 60_000,
          };
          return {
            status: 'confirmed',
            accountId: binding.accountId,
            binding: this.secrets.seal(
              JSON.stringify(binding),
              'binding:' + context,
            ),
          };
        }
        default:
          throw new Error('Unexpected Weixin login status');
      }
    } catch {
      throw new ORPCError('BAD_GATEWAY');
    }
  }

  async get(actor: string, scope: ChannelScope) {
    const key = await this.targets.managedScopeKey(actor, scope);
    const [row]: Row[] = await this.db.query(
      "SELECT c.id,c.enabled,c.external_bot_id,c.target,c.thread_id,p.needs_login FROM channel_connections c JOIN weixin_channel_poll p ON p.connection_id=c.id WHERE scope_key=$1 AND provider='weixin'",
      [key],
    );
    return row ? publicView(row) : null;
  }

  async save(actor: string, scope: ChannelScope, data: WeixinSettings) {
    const key = await this.targets.managedScopeKey(actor, scope);
    const binding = data.binding
      ? this.unpack<Binding>(
          data.binding,
          'binding:' + JSON.stringify([actor, key]),
        )
      : undefined;
    try {
      return await this.db.transaction(async (db) => {
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          'channel:weixin:' + key,
        ]);
        const [old]: Row[] = await db.query(
          "SELECT * FROM channel_connections WHERE scope_key=$1 AND provider='weixin' FOR UPDATE",
          [key],
        );
        if (!old && !binding) throw new ORPCError('BAD_REQUEST');
        const id = old?.id ?? randomUUID();
        const accountId = binding?.accountId ?? old.external_bot_id;
        const senderIds = binding ? [binding.sender] : old.sender_ids;
        const credential = binding
          ? this.secrets.seal(
              JSON.stringify({
                token: binding.token,
                baseUrl: binding.baseUrl,
              }),
              id,
            )
          : old.credential;
        const threadId = await this.targets.resolveThreadBinding(
          actor,
          scope,
          data.target,
          old,
        );
        const [row]: Row[] = await db.query(
          `INSERT INTO channel_connections
          (id,scope_key,provider,actor_id,external_bot_id,credential,sender_ids,enabled,target,thread_id,revision)
          VALUES ($1,$2,'weixin',$3,$4,$5,$6,$7,$8,$9,$10)
          ON CONFLICT (scope_key,provider) DO UPDATE SET actor_id=EXCLUDED.actor_id,external_bot_id=EXCLUDED.external_bot_id,
          credential=EXCLUDED.credential,sender_ids=EXCLUDED.sender_ids,enabled=EXCLUDED.enabled,target=EXCLUDED.target,
          thread_id=EXCLUDED.thread_id,revision=EXCLUDED.revision RETURNING *`,
          [
            id,
            key,
            actor,
            accountId,
            credential,
            senderIds,
            data.enabled,
            data.target.type,
            threadId,
            randomUUID(),
          ],
        );
        const [poll] = await db.query(
          `INSERT INTO weixin_channel_poll(connection_id) VALUES ($1)
          ON CONFLICT (connection_id) DO UPDATE SET lease=NULL,available_at=now(),
          cursor=CASE WHEN $2 THEN '' ELSE weixin_channel_poll.cursor END,
          needs_login=CASE WHEN $3 THEN false ELSE weixin_channel_poll.needs_login END RETURNING needs_login`,
          [id, old?.external_bot_id !== accountId, !!binding],
        );
        return publicView({ ...row, ...poll });
      });
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === '23505'
      )
        throw new ORPCError('CONFLICT');
      throw error;
    }
  }
  async remove(actor: string, scope: ChannelScope) {
    const key = await this.targets.managedScopeKey(actor, scope);
    await this.db.query(
      "DELETE FROM channel_connections WHERE scope_key=$1 AND provider='weixin'",
      [key],
    );
  }

  /** Claim one due account without holding a database connection during the network poll. */
  async pollOne(signal: AbortSignal): Promise<boolean> {
    const lease = randomUUID();
    const [row] = await this.db.query(
      `WITH due AS (
      SELECT p.connection_id FROM weixin_channel_poll p JOIN channel_connections c ON c.id=p.connection_id
      WHERE c.provider='weixin' AND c.enabled AND NOT p.needs_login AND p.available_at<=now()
      ORDER BY p.available_at FOR UPDATE OF p SKIP LOCKED LIMIT 1
    ), claimed AS (UPDATE weixin_channel_poll p SET lease=$1,available_at=now()+interval '90 seconds'
      FROM due,channel_connections c WHERE p.connection_id=due.connection_id AND c.id=due.connection_id
      RETURNING p.cursor,c.id,c.revision,c.credential,c.external_bot_id) SELECT * FROM claimed`,
      [lease],
    );
    if (!row) return false;
    let cursor = row.cursor as string;
    let needsLogin = false;
    let delay = 1;
    try {
      signal.throwIfAborted();
      const credentials = JSON.parse(this.secrets.open(row.credential, row.id));
      const result = await pollWeixin(
        this.mastra,
        { ...credentials, accountId: row.external_bot_id },
        cursor,
        signal,
        ({ contextToken, media, ...message }) =>
          this.targets.deliver(
            {
              id: row.id,
              revision: row.revision,
              provider: 'weixin',
              displayName: '微信频道',
              roomDelivery: 'bot-thread',
            },
            message,
            async (db, target, inputId, actor) => {
              let instructions =
                '这条私信缺少微信回复凭据，请等对方发来新消息后再回复。';
              if (contextToken) {
                await this.replies.record(db, row.id, target, inputId, {
                  accountId: row.external_bot_id,
                  senderId: message.senderId,
                  contextToken,
                });
                instructions = `回复原发件人请调用 reply_weixin，传入 messageId=${inputId}，可提供 text（回复正文）或 attachments（工作区附件），也可同时提供。`;
              }
              if (target.type === 'room')
                instructions +=
                  '这是一条私信。仅在聊天室成员需要知晓时，用 send_message 单独说明相关事项。';
              const paths = await saveWeixinAttachments(
                this.threads,
                actor,
                target.id,
                inputId,
                media,
                signal,
              );
              const attachments = paths.length
                ? '\n微信附件（工作区）：\n' + paths.join('\n')
                : '';
              return `\n${instructions}${attachments}\n\n微信用户消息：`;
            },
          ),
      );
      if (result.expired) needsLogin = true;
      else cursor = result.cursor;
    } catch {
      delay = signal.aborted ? 0 : 10;
    } finally {
      // Do not advance a cursor past a failed delivery, rebind, or target change.
      await this.db.query(
        `UPDATE weixin_channel_poll p SET lease=NULL,
        cursor=CASE WHEN c.revision=$3 THEN $4 ELSE p.cursor END,
        needs_login=(c.revision=$3 AND $5),available_at=now()+$6 * interval '1 second'
        FROM channel_connections c WHERE p.connection_id=$1 AND p.lease=$2 AND c.id=p.connection_id`,
        [row.id, lease, row.revision, cursor, needsLogin, delay],
      );
    }
    return true;
  }
}
