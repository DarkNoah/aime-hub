import { createHash, randomUUID } from 'node:crypto';
import { ORPCError } from '@orpc/server';
import type { DataSource, EntityManager } from 'typeorm';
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
import type { ChannelWebhookEvent } from '../../mastra/channels/webhook.js';

export type StoredTarget = {
  target: ChannelTarget['type'];
  thread_id: string | null;
};
type BoundTarget = StoredTarget & { actor_id: string };
export type NativeChannelTarget = { type: 'room' | 'thread'; id: string };
export type ChannelReplyTarget = NativeChannelTarget & { scopeKey: string };
type FormatChannelBody = (
  target: NativeChannelTarget,
  actor: string,
) => Promise<string>;
type DeliveryRow = BoundTarget & {
  scope_key: string;
  external_bot_id: string;
  sender_ids: string[];
  additional_prompt: string;
};

export function readChannelTarget(row: StoredTarget): ChannelTarget {
  return row.target === 'room'
    ? { type: 'room' }
    : { type: 'thread', threadId: row.thread_id ?? undefined };
}

function stableId(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

type ChannelSource = {
  id: string;
  revision: string;
  provider: string;
  displayName: string;
  webhook?: ChannelWebhookEvent;
};

/** Weixin scopes new receipts by sender and still recognizes receipts saved before batching. */
export async function acceptChannelMessage(
  db: EntityManager,
  connectionId: string,
  accountId: string,
  wireId: string,
  senderId?: string,
) {
  const legacy = stableId(accountId, wireId);
  const receipt = senderId ? stableId(accountId, senderId, wireId) : legacy;
  const rows = await db.query(
    `INSERT INTO channel_deliveries(connection_id,message_id)
     SELECT $1,$2 WHERE NOT EXISTS (
       SELECT 1 FROM channel_deliveries WHERE connection_id=$1 AND message_id=$3)
     ON CONFLICT DO NOTHING RETURNING message_id`,
    [connectionId, receipt, legacy],
  );
  return rows.length ? stableId(connectionId, receipt).slice(0, 32) : undefined;
}

export function nextChannelThreadId(
  id: string,
  revision: string,
  previous: string | null,
) {
  return stableId('thread', id, revision, previous ?? '').slice(0, 16);
}

export class ChannelTargets {
  constructor(
    private db: DataSource,
    private rooms: Pick<GroupChatService, 'openDefault'>,
    private threads: Pick<
      ThreadService,
      | 'channelThreadOptions'
      | 'channelThread'
      | 'createThread'
      | 'run'
      | 'runGroupChat'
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

  async managedScope(actor: string, key: string): Promise<ChannelScope> {
    const scope: ChannelScope = key.startsWith('project:')
      ? { projectId: key.slice(8) }
      : key.startsWith('plugin:')
        ? { pluginId: key.slice(7) }
        : {};
    if ((await this.managedScopeKey(actor, scope)) !== key)
      throw new ORPCError('FORBIDDEN');
    return scope;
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
      await db.query(
        'UPDATE channel_connections SET actor_id=$2, target=$3, thread_id=$4, revision=$5 WHERE id=$1',
        [connectionId, actor, target.type, threadId, randomUUID()],
      );
      return readChannelTarget({ target: target.type, thread_id: threadId });
    });
  }

  async deliver(source: ChannelSource, message: ChannelMessage) {
    return this.db.transaction((db) =>
      this.deliverInTransaction(db, source, message),
    );
  }

  async deliverInTransaction(
    db: EntityManager,
    source: ChannelSource,
    message: ChannelMessage,
    accepted?: { inputId: string; formatBody: FormatChannelBody },
  ) {
    const { id, revision, provider, displayName } = source;
    const [row]: DeliveryRow[] = await db.query(
      'SELECT scope_key, actor_id, target, thread_id, external_bot_id, sender_ids, additional_prompt FROM channel_connections WHERE id=$1 AND enabled AND revision=$2 AND provider=$3 FOR UPDATE',
      [id, revision, provider],
    );
    if (!row || !row.sender_ids.includes(message.senderId)) return 'inactive';
    const actor = row.actor_id;
    const [active] = await db.query(
      'SELECT id FROM users WHERE id=$1 AND NOT COALESCE(banned,false)',
      [actor],
    );
    if (!active) return 'inactive';
    const scope = await this.managedScope(actor, row.scope_key);
    const inputId =
      accepted?.inputId ??
      (await acceptChannelMessage(db, id, row.external_bot_id, message.id));
    if (!inputId) return 'duplicate';
    const messageText = async (target: NativeChannelTarget) => {
      const body = accepted
        ? await accepted.formatBody(target, actor)
        : message.text;
      return `[${displayName} · ${source.webhook?.kind ?? message.senderId}]\n${body}`;
    };
    if (row.target === 'room') {
      const room = await this.rooms.openDefault(
        actor,
        scope.projectId,
        scope.pluginId,
      );
      const bot = room.agents.find((agent) => agent.id === room.botAgentId);
      if (!bot?.enabled) throw new Error('Channel target bot is unavailable');
      await this.threads.runGroupChat(
        actor,
        bot.threadId,
        {
          ...bot.settings,
          id: inputId,
          isImmediate: true,
          createdBy: actor,
          parts: [
            ...(row.additional_prompt
              ? [
                  {
                    type: 'text' as const,
                    text: '[渠道附加提示词]\n' + row.additional_prompt,
                  },
                ]
              : []),
            {
              type: 'text',
              text: await messageText({ type: 'room', id: bot.threadId }),
            },
          ],
        },
        source.webhook,
      );
      return 'delivered';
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
      const nextId = nextChannelThreadId(id, revision, row.thread_id);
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
    await this.threads.run(
      actor,
      thread.id,
      {
        id: inputId,
        model: thread.model,
        agentId: thread.agentId,
        reasoningEffort: thread.reasoningEffort,
        parts: [
          {
            type: 'text',
            text: await messageText({ type: 'thread', id: thread.id }),
          },
        ],
        isImmediate: false,
        createdBy: actor,
      },
      source.webhook,
    );
    return 'delivered';
  }
}
