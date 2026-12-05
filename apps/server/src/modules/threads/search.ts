import { escapeIdentifier } from 'pg';
import { isThreadSystemAdmin } from './scope.js';
import type { DataSource } from 'typeorm';
import type { ThreadSearchHit, ThreadSearchPage } from '@aime/shared/threads';
import type { PluginAccessService } from '../plugins/access.js';

const PAGE_SIZE = 20;

export class ThreadSearchService {
  constructor(
    private database: DataSource,
    private pluginAccess: Pick<PluginAccessService, 'allowedIds'>,
    private storageSchema = 'mastra',
  ) {}

  async search(
    userId: string,
    input: { keyword: string; page: number; projectId?: string },
  ): Promise<ThreadSearchPage> {
    return this.database.transaction('REPEATABLE READ', async (db) => {
      const storage = escapeIdentifier(this.storageSchema);
      const isAdmin =
        !input.projectId && (await isThreadSystemAdmin(db, userId));
      const plugins = await this.pluginAccess.allowedIds(userId, db);
      // Resolve membership, plugin grants and message matches in the same snapshot.
      // Limit each thread to its most recent visible hit, even when its title also matches.
      const hits = await db.query<ThreadSearchHit[]>(
        `WITH scopes(resource_id, project_id) AS (
           SELECT 'user:' || $1::text, NULL::text WHERE $4::text IS NULL
           UNION ALL SELECT 'system:automations', NULL WHERE $4 IS NULL AND $5::boolean
           UNION ALL
           SELECT 'project:' || p.id, p.id FROM project_members pm
           JOIN projects p ON p.id = pm.project_id AND p.deleted_at IS NULL
           WHERE pm.user_id = $1 AND pm.deleted_at IS NULL AND ($4 IS NULL OR p.id = $4)
         )
         SELECT t.id, t.title, s.project_id AS "projectId", hit.snippet
         FROM scopes s JOIN ${storage}.mastra_threads t ON t."resourceId" = s.resource_id
         LEFT JOIN LATERAL (
           SELECT (CASE WHEN pos > 33 THEN '…' ELSE '' END) ||
             substr(part.text, greatest(pos - 32, 1), least(pos - 1, 32) + length($2) + 64) ||
             (CASE WHEN length(part.text) >= pos + length($2) + 64 THEN '…' ELSE '' END) AS snippet
           FROM ${storage}.mastra_messages m
           CROSS JOIN LATERAL chat_search_text_parts(m.role, m.type, m.content)
             WITH ORDINALITY AS part(text, ordinal)
           CROSS JOIN LATERAL (SELECT strpos(lower(part.text), lower($2)) AS pos) location
           WHERE m.thread_id = t.id AND (m."resourceId" IS NULL OR m."resourceId" = t."resourceId")
             AND m.role IN ('user','assistant','signal') AND pos > 0
           ORDER BY m."createdAt" DESC, m.id DESC, part.ordinal
           LIMIT 1
         ) hit ON true
         WHERE jsonb_typeof(t.metadata->'archivedAt') IS DISTINCT FROM 'string'
           AND NOT (coalesce(t.metadata, '{}') ?| ARRAY['groupChat','goalJudge'])
           AND (t.metadata->>'automation' IS NULL OR t.metadata#>'{automation,visible}' = 'true'::jsonb)
           AND (t.metadata->>'plugin' IS NULL OR t.metadata->>'plugin' = ANY($3::text[]))
           AND (t.metadata->>'workspacePlugin' IS NULL OR t.metadata->>'workspacePlugin' = ANY($3))
           AND (strpos(lower(t.title), lower($2)) > 0 OR hit.snippet IS NOT NULL)
         ORDER BY t."updatedAt" DESC, t.id DESC LIMIT $6 OFFSET $7`,
        [
          userId,
          input.keyword,
          [...plugins],
          input.projectId ?? null,
          isAdmin,
          PAGE_SIZE + 1,
          input.page * PAGE_SIZE,
        ],
      );
      return {
        threads: hits.slice(0, PAGE_SIZE),
        hasMore: hits.length > PAGE_SIZE,
      };
    });
  }
}
