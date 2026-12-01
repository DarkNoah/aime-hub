import { createHash, randomUUID } from 'node:crypto';
import { ORPCError } from '@orpc/server';
import type { DataSource } from 'typeorm';
import type { Mastra } from '@mastra/core/mastra';
import type {
  ChannelScope,
  TelegramConnection,
  TelegramSettings,
} from '@aime/shared/channels';
import { chatSettingsSchema } from '@aime/shared/threads';
import { SecretBox } from '../../lib/secret-box.js';
import {
  receiveTelegram,
  registerTelegramWebhook,
  verifyTelegramToken,
  telegramWebhookPath,
  type ChannelMessage,
} from '../../mastra/channels/telegram.js';
import { groupChatResourceId } from '../group-chats/metadata.js';
import type { GroupChatService } from '../group-chats/service.js';
import type { PluginRoomAccess } from '../group-chats/plugin-access.js';
import type { ProjectService } from '../projects/service.js';
import type { ThreadService } from '../threads/service.js';

type ConnectionRow = {
  id: string;
  scope_key: string;
  actor_id: string;
  external_bot_id: string;
  credential: string;
  sender_ids: string[];
  enabled: boolean;
  target: 'room' | 'thread';
  thread_id: string | null;
  revision: string;
};

const scopedTelegram = "scope_key = $1 AND provider = 'telegram'";
function view(row: ConnectionRow): TelegramConnection {
  return {
    id: row.id,
    enabled: row.enabled,
    senderIds: row.sender_ids,
    target:
      row.target === 'room'
        ? { type: 'room' }
        : { type: 'thread', threadId: row.thread_id ?? undefined },
    webhookPath: telegramWebhookPath(row.id),
  };
}

function stableId(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

export class ChannelService {
  private readonly secrets: SecretBox;
  constructor(
    private db: DataSource,
    private mastra: Mastra,
    private rooms: Pick<GroupChatService, 'openDefault' | 'send'>,
    private threads: Pick<
      ThreadService,
      'channelThreadOptions' | 'channelThread' | 'createThread' | 'run'
    >,
    private projects: Pick<ProjectService, 'assertMember' | 'preferences'>,
    private plugins: Pick<PluginRoomAccess, 'assertAccess' | 'isAdmin'>,
    secret: string,
  ) {
    this.secrets = new SecretBox(secret, 'channel-connections-v1');
  }

  private async manage(userId: string, scope: ChannelScope) {
    if (scope.projectId) {
      const { role } = await this.projects.assertMember(
        userId,
        scope.projectId,
      );
      if (role === 'member') throw new ORPCError('FORBIDDEN');
    }
    if (scope.pluginId) {
      await this.plugins.assertAccess(scope.pluginId, userId);
      if (!(await this.plugins.isAdmin(userId)))
        throw new ORPCError('FORBIDDEN');
    }
    return groupChatResourceId(userId, scope.projectId, scope.pluginId);
  }

  async get(userId: string, scope: ChannelScope) {
    const key = await this.manage(userId, scope);
    const [row]: ConnectionRow[] = await this.db.query(
      `SELECT * FROM channel_connections WHERE ${scopedTelegram}`,
      [key],
    );
    return row ? view(row) : null;
  }

  async threadOptions(userId: string, scope: ChannelScope) {
    await this.manage(userId, scope);
    return this.threads.channelThreadOptions(
      userId,
      scope.projectId,
      scope.pluginId,
    );
  }

  async save(userId: string, scope: ChannelScope, data: TelegramSettings) {
    const key = await this.manage(userId, scope);
    const threadId =
      data.target.type === 'thread' ? data.target.threadId : undefined;
    const selected = threadId
      ? await this.threads.channelThread(
          userId,
          threadId,
          scope.projectId,
          scope.pluginId,
        )
      : undefined;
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
        // An archived/deleted binding can still be edited or paused. Delivery replaces it on demand.
        if (selected === null && old?.thread_id !== threadId)
          throw new ORPCError('BAD_REQUEST');
        const id = old?.id ?? randomUUID();
        const token =
          data.botToken ?? (old && this.secrets.open(old.credential, id));
        if (!token) throw new ORPCError('BAD_REQUEST');
        const [saved]: ConnectionRow[] = await db.query(
          `INSERT INTO channel_connections (id,scope_key,provider,actor_id,external_bot_id,credential,sender_ids,enabled,target,thread_id,revision)
           VALUES ($1,$2,'telegram',$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (scope_key,provider) DO UPDATE SET actor_id=EXCLUDED.actor_id, external_bot_id=EXCLUDED.external_bot_id,
           credential=EXCLUDED.credential, sender_ids=EXCLUDED.sender_ids, enabled=EXCLUDED.enabled, target=EXCLUDED.target,
           thread_id=EXCLUDED.thread_id, revision=EXCLUDED.revision RETURNING *`,
          [
            id,
            key,
            userId,
            token.split(':')[0],
            this.secrets.seal(token, id),
            [...new Set(data.senderIds)],
            data.enabled,
            data.target.type,
            threadId ??
              (data.target.type === 'thread' &&
              old?.target === 'thread' &&
              (!scope.pluginId || old.actor_id === userId)
                ? old.thread_id
                : null),
            randomUUID(),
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
    const key = await this.manage(userId, scope);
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
    const key = await this.manage(userId, scope);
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
      (msg) => this.deliver(row, msg),
    );
  }

  private async deliver(connection: ConnectionRow, message: ChannelMessage) {
    const { id, revision } = connection;
    await this.db.transaction(async (db) => {
      const [row]: ConnectionRow[] = await db.query(
        'SELECT * FROM channel_connections WHERE id=$1 AND enabled AND revision=$2 FOR UPDATE',
        [id, revision],
      );
      if (!row || !row.sender_ids.includes(message.senderId)) return;
      const actor = row.actor_id;
      const [active] = await db.query(
        'SELECT id FROM users WHERE id=$1 AND NOT COALESCE(banned,false)',
        [actor],
      );
      if (!active) return;
      const scope: ChannelScope = row.scope_key.startsWith('project:')
        ? { projectId: row.scope_key.slice(8) }
        : row.scope_key.startsWith('plugin:')
          ? { pluginId: row.scope_key.slice(7) }
          : {};
      if ((await this.manage(actor, scope)) !== row.scope_key)
        throw new ORPCError('FORBIDDEN');
      const messageId = stableId(row.external_bot_id, message.id);
      const accepted = await db.query(
        `INSERT INTO channel_deliveries(connection_id,message_id) VALUES ($1,$2)
        ON CONFLICT DO NOTHING RETURNING message_id`,
        [id, messageId],
      );
      if (!accepted.length) return;
      const inputId = stableId(id, messageId).slice(0, 32);
      const text = `[Telegram · ${message.senderId}]\n${message.text}`;
      if (row.target === 'room') {
        const room = await this.rooms.openDefault(
          actor,
          scope.projectId,
          scope.pluginId,
        );
        await this.rooms.send(actor, room.id, { id: inputId, text });
        return;
      }
      const lookup = (threadId: string) =>
        this.threads.channelThread(
          actor,
          threadId,
          scope.projectId,
          scope.pluginId,
        );
      let thread = row.thread_id ? await lookup(row.thread_id) : null;
      if (!thread) {
        // Deterministic across transaction retries, including a crash after Mastra created its thread.
        const nextId = stableId(
          'thread',
          id,
          revision,
          row.thread_id ?? '',
        ).slice(0, 16);
        thread = await lookup(nextId);
        if (!thread) {
          const settings = scope.projectId
            ? await this.projects.preferences(actor, scope.projectId)
            : chatSettingsSchema.parse({});
          thread = await this.threads.createThread(
            actor,
            {
              ...settings,
              title: 'Telegram',
              projectId: scope.projectId,
              plugin: scope.pluginId,
              usePluginWorkspace: !!scope.pluginId,
            },
            nextId,
          );
        }
        await db.query(
          'UPDATE channel_connections SET thread_id=$2 WHERE id=$1',
          [id, thread.id],
        );
      }
      await this.threads.run(actor, thread.id, {
        id: inputId,
        model: thread.model,
        agentId: thread.agentId,
        reasoningEffort: thread.reasoningEffort,
        parts: [{ type: 'text', text }],
        isImmediate: false,
        createdBy: actor,
      });
    });
  }
}
