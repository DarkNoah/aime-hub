import { randomUUID } from 'node:crypto';
import { ORPCError } from '@orpc/server';
import type { DataSource } from 'typeorm';
import type { Mastra } from '@mastra/core/mastra';
import type {
  ChannelScope,
  TelegramConnection,
  TelegramSettings,
} from '@aime/shared/channels';
import { SecretBox } from '../../lib/secret-box.js';
import {
  receiveTelegram,
  registerTelegramWebhook,
  verifyTelegramToken,
  telegramWebhookPath,
} from '../../mastra/channels/telegram.js';
import {
  ChannelTargets,
  readChannelTarget,
  type StoredTarget,
} from './targets.js';
import type { GroupChatService } from '../group-chats/service.js';
import type { PluginRoomAccess } from '../group-chats/plugin-access.js';
import type { ProjectService } from '../projects/service.js';
import type { ThreadService } from '../threads/service.js';

import { WeixinChannels } from './weixin.js';
import { WebhookChannels } from './webhook.js';

type ConnectionRow = StoredTarget & {
  id: string;
  scope_key: string;
  actor_id: string;
  external_bot_id: string;
  credential: string;
  sender_ids: string[];
  enabled: boolean;
  revision: string;
  additional_prompt: string;
};

const scopedTelegram = "scope_key = $1 AND provider = 'telegram'";
function view(row: ConnectionRow): TelegramConnection {
  return {
    id: row.id,
    enabled: row.enabled,
    senderIds: row.sender_ids,
    additionalPrompt: row.additional_prompt,
    target: readChannelTarget(row),
    webhookPath: telegramWebhookPath(row.id),
  };
}

export class ChannelService {
  private readonly secrets: SecretBox;
  readonly targets: ChannelTargets;
  readonly weixin: WeixinChannels;
  readonly webhooks: WebhookChannels;
  constructor(
    private db: DataSource,
    private mastra: Mastra,
    rooms: Pick<GroupChatService, 'openDefault'>,
    threads: Pick<
      ThreadService,
      | 'channelThreadOptions'
      | 'channelThread'
      | 'createThread'
      | 'run'
      | 'runGroupChat'
      | 'withWorkspaceFiles'
      | 'resolveWorkspaceFile'
    >,
    projects: Pick<ProjectService, 'assertMember' | 'preferences'>,
    plugins: Pick<PluginRoomAccess, 'assertAccess' | 'isAdmin'>,
    secret: string,
    runtimeDb: DataSource = db,
  ) {
    this.targets = new ChannelTargets(db, rooms, threads, projects, plugins);
    this.secrets = new SecretBox(secret, 'channel-connections-v1');
    this.webhooks = new WebhookChannels(
      db,
      this.targets,
      new SecretBox(secret, 'webhook-channel-v1'),
    );
    this.weixin = new WeixinChannels(
      db,
      this.targets,
      new SecretBox(secret, 'weixin-channel-v1'),
      mastra,
      threads,
      runtimeDb,
    );
  }

  async get(userId: string, scope: ChannelScope) {
    const key = await this.targets.managedScopeKey(userId, scope);
    const [row]: ConnectionRow[] = await this.db.query(
      `SELECT * FROM channel_connections WHERE ${scopedTelegram}`,
      [key],
    );
    return row ? view(row) : null;
  }

  async save(userId: string, scope: ChannelScope, data: TelegramSettings) {
    const key = await this.targets.managedScopeKey(userId, scope);
    if (data.botToken) {
      try {
        await verifyTelegramToken(data.botToken);
      } catch {
        throw new ORPCError('TELEGRAM_TOKEN_UNVERIFIED', { status: 422 });
      }
    }
    try {
      return await this.db.transaction(async (db) => {
        await db.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`channel:telegram:${key}`],
        );
        const [old]: ConnectionRow[] = await db.query(
          `SELECT * FROM channel_connections WHERE ${scopedTelegram} FOR UPDATE`,
          [key],
        );
        const threadId = await this.targets.resolveThreadBinding(
          userId,
          scope,
          data.target,
          old,
        );
        const id = old?.id ?? randomUUID();
        const token =
          data.botToken ?? (old && this.secrets.open(old.credential, id));
        if (!token) throw new ORPCError('BAD_REQUEST');
        const [saved]: ConnectionRow[] = await db.query(
          `INSERT INTO channel_connections (id,scope_key,provider,actor_id,external_bot_id,credential,sender_ids,enabled,target,thread_id,revision,additional_prompt)
           VALUES ($1,$2,'telegram',$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (scope_key,provider,connection_key) DO UPDATE SET actor_id=EXCLUDED.actor_id, external_bot_id=EXCLUDED.external_bot_id,
           credential=EXCLUDED.credential, sender_ids=EXCLUDED.sender_ids, enabled=EXCLUDED.enabled, target=EXCLUDED.target,
           thread_id=EXCLUDED.thread_id, revision=EXCLUDED.revision, additional_prompt=EXCLUDED.additional_prompt RETURNING *`,
          [
            id,
            key,
            userId,
            token.split(':')[0],
            this.secrets.seal(token, id),
            [...new Set(data.senderIds)],
            data.enabled,
            data.target.type,
            threadId,
            randomUUID(),
            data.additionalPrompt ?? old?.additional_prompt ?? '',
          ],
        );
        return view(saved);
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

  async register(userId: string, scope: ChannelScope, origin: string) {
    const key = await this.targets.managedScopeKey(userId, scope);
    if (!origin.startsWith('https://')) throw new ORPCError('BAD_REQUEST');
    return this.db.transaction(async (db) => {
      const [row]: ConnectionRow[] = await db.query(
        `SELECT * FROM channel_connections WHERE ${scopedTelegram} FOR UPDATE`,
        [key],
      );
      if (!row) throw new ORPCError('NOT_FOUND');
      try {
        await registerTelegramWebhook(
          row.id,
          this.secrets.open(row.credential, row.id),
          origin,
        );
      } catch {
        throw new ORPCError('BAD_GATEWAY');
      }
    });
  }

  async remove(userId: string, scope: ChannelScope) {
    const key = await this.targets.managedScopeKey(userId, scope);
    await this.db.query(
      `DELETE FROM channel_connections WHERE ${scopedTelegram}`,
      [key],
    );
  }

  async webhook(id: string, request: Request) {
    const [row]: ConnectionRow[] = await this.db.query(
      "SELECT * FROM channel_connections WHERE id=$1 AND provider='telegram'",
      [id],
    );
    if (!row) return new Response(null, { status: 404 });
    return receiveTelegram(
      this.mastra,
      {
        id,
        token: this.secrets.open(row.credential, id),
        enabled: row.enabled,
        senderIds: row.sender_ids,
      },
      request,
      async (message) => {
        await this.targets.deliver(
          {
            id,
            revision: row.revision,
            provider: 'telegram',
            displayName: 'Telegram',
          },
          message,
        );
      },
    );
  }
}
