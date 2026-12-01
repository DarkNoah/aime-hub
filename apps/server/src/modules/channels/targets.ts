import { createHash, randomUUID } from 'node:crypto';
import { ORPCError } from '@orpc/server';
import type { DataSource } from 'typeorm';
import type {
  ChannelMessage,
  ChannelScope,
  ChannelTarget,
} from '@aime/shared/channels';
import { chatSettingsSchema } from '@aime/shared/threads';
import { groupChatResourceId } from '../group-chats/metadata.js';
import type { GroupChatService } from '../group-chats/service.js';
import type { PluginRoomAccess } from '../group-chats/plugin-access.js';
import type { ProjectService } from '../projects/service.js';
import type { ThreadService } from '../threads/service.js';

export type StoredTarget = {
  target: ChannelTarget['type'];
  thread_id: string | null;
};
type BoundTarget = StoredTarget & { actor_id: string };
type DeliveryRow = BoundTarget & {
  scope_key: string;
  external_bot_id: string;
  sender_ids: string[];
};

export function readChannelTarget(row: StoredTarget): ChannelTarget {
  return row.target === 'room'
    ? { type: 'room' }
    : { type: 'thread', threadId: row.thread_id ?? undefined };
}

function stableId(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

export class ChannelTargets {
  constructor(
    private db: DataSource,
    private rooms: Pick<GroupChatService, 'openDefault' | 'send'>,
    private threads: Pick<
      ThreadService,
      'channelThreadOptions' | 'channelThread' | 'createThread' | 'run'
    >,
    private projects: Pick<ProjectService, 'assertMember' | 'preferences'>,
    private plugins: Pick<PluginRoomAccess, 'assertAccess' | 'isAdmin'>,
  ) {}

  async managedScopeKey(userId: string, scope: ChannelScope) {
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

  async threadOptions(userId: string, scope: ChannelScope) {
    await this.managedScopeKey(userId, scope);
    return this.threads.channelThreadOptions(
      userId,
      scope.projectId,
      scope.pluginId,
    );
  }

  async resolveThreadBinding(
    actor: string,
    scope: ChannelScope,
    target: ChannelTarget,
    previous?: BoundTarget,
  ) {
    if (target.type === 'room') return null;
    const previousId =
      previous?.target === 'thread' &&
      (!scope.pluginId || previous.actor_id === actor)
        ? previous.thread_id
        : null;
    if (!target.threadId) return previousId;
    const thread = await this.threads.channelThread(
      actor,
      target.threadId,
      scope.projectId,
      scope.pluginId,
    );
    // Keep an existing archived/deleted binding editable. Delivery recreates it on demand.
    if (!thread && target.threadId !== previousId)
      throw new ORPCError('BAD_REQUEST');
    return target.threadId;
  }

  async getTarget(actor: string, scope: ChannelScope, connectionId: string) {
    const key = await this.managedScopeKey(actor, scope);
    const [row]: StoredTarget[] = await this.db.query(
      'SELECT target, thread_id FROM channel_connections WHERE id=$1 AND scope_key=$2',
      [connectionId, key],
    );
    if (!row) throw new ORPCError('NOT_FOUND');
    return readChannelTarget(row);
  }

  async setTarget(
    actor: string,
    scope: ChannelScope,
    connectionId: string,
    target: ChannelTarget,
  ) {
    const key = await this.managedScopeKey(actor, scope);
    return this.db.transaction(async (db) => {
      const [row]: BoundTarget[] = await db.query(
        'SELECT target, thread_id, actor_id FROM channel_connections WHERE id=$1 AND scope_key=$2 FOR UPDATE',
        [connectionId, key],
      );
      if (!row) throw new ORPCError('NOT_FOUND');
      const threadId = await this.resolveThreadBinding(
        actor,
        scope,
        target,
        row,
      );
      if (
        row.actor_id === actor &&
        row.target === target.type &&
        row.thread_id === threadId
      )
        return readChannelTarget(row);
      const [updated]: StoredTarget[] = await db.query(
        'UPDATE channel_connections SET actor_id=$2, target=$3, thread_id=$4, revision=$5 WHERE id=$1 RETURNING target, thread_id',
        [connectionId, actor, target.type, threadId, randomUUID()],
      );
      return readChannelTarget(updated);
    });
  }

  async deliver(
    source: {
      id: string;
      revision: string;
      provider: string;
      displayName: string;
    },
    message: ChannelMessage,
  ) {
    const { id, revision, provider, displayName } = source;
    await this.db.transaction(async (db) => {
      const [row]: DeliveryRow[] = await db.query(
        'SELECT scope_key, actor_id, target, thread_id, external_bot_id, sender_ids FROM channel_connections WHERE id=$1 AND enabled AND revision=$2 AND provider=$3 FOR UPDATE',
        [id, revision, provider],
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
      if ((await this.managedScopeKey(actor, scope)) !== row.scope_key)
        throw new ORPCError('FORBIDDEN');
      const messageId = stableId(row.external_bot_id, message.id);
      const accepted = await db.query(
        `INSERT INTO channel_deliveries(connection_id,message_id) VALUES ($1,$2)
        ON CONFLICT DO NOTHING RETURNING message_id`,
        [id, messageId],
      );
      if (!accepted.length) return;
      const inputId = stableId(id, messageId).slice(0, 32);
      const text = `[${displayName} · ${message.senderId}]\n${message.text}`;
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
              title: displayName,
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
