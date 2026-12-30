import { ChatBackgroundTasksPG } from './background-task-storage.js';
import { PostgresStore } from '@mastra/pg';
import { ChatMemory, type ChatMemoryConfig } from './memory.js';
import { escapeIdentifier, type Pool } from 'pg';

export class ChatPostgresStore extends PostgresStore {
  constructor(
    pool: Pool,
    private readonly chatSchema: string,
  ) {
    super({ id: 'aime-chat', pool, schemaName: chatSchema });
  }

  /** A session-local change detector. Never persist tuple versions or use them for ordering. */
  async messageVersions(
    scope: { threadId: string; resourceId: string },
    limit: number,
    previous: string[],
  ) {
    const schema = escapeIdentifier(this.chatSchema);
    // Match Mastra's newest page, including its tie breaker. Check the previous
    // IDs too, so an item pushed off the page isn't mistaken for a deletion.
    const { rows } = await this.pool.query<{ id: string; version: string }>(
      `WITH recent AS (
         SELECT id FROM ${schema}.mastra_messages
         WHERE thread_id=$1 AND "resourceId"=$2
         ORDER BY "createdAt" DESC, id DESC LIMIT $3
       )
       SELECT m.id, m.xmin::text || ':' || m.ctid::text AS version
       FROM ${schema}.mastra_messages m
       JOIN ${schema}.mastra_threads t ON t.id=m.thread_id AND t."resourceId"=m."resourceId"
       WHERE m.thread_id=$1 AND m."resourceId"=$2
         AND (m.id IN (SELECT id FROM recent) OR m.id=ANY($4::text[]))
       ORDER BY m."createdAt" DESC, m.id DESC`,
      [scope.threadId, scope.resourceId, limit, previous],
    );
    return rows;
  }
}

export function createChatStorage(
  pool: Pool,
  schemaName = 'mastra',
  config: ChatMemoryConfig = {},
) {
  const storage = new ChatPostgresStore(pool, schemaName);
  storage.stores.backgroundTasks = new ChatBackgroundTasksPG({
    client: storage.db,
    schemaName,
  });
  const memory = new ChatMemory({
    ...config,
    storage,
    options: {
      lastMessages: 40,
      semanticRecall: false,
      ...config.options,
      generateTitle: false,
    },
  });
  return { storage, memory };
}
