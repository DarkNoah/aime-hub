import type { EntityManager } from 'typeorm';
import type { PaperAccount } from '../../paper-trading.js';
import { groups, TradeError } from './orders.js';
import { selections } from './migration.js';

export async function paperAccounts(
  db: Pick<EntityManager, 'query'>,
  owner: string,
  groupId?: string,
) {
  const rows = await db.query<(PaperAccount & { selected: boolean })[]>(
    `SELECT g.id, g.name, g.settings, s.group_id IS NOT NULL AS selected
     FROM ${groups} g LEFT JOIN ${selections} s ON s.group_id=g.id AND s.user_id=g.user_id
     WHERE g.user_id=$1 AND ($2::uuid IS NULL OR g.id=$2) ORDER BY g.created_at, g.id`,
    [owner, groupId ?? null],
  );
  return {
    selectedGroupId: rows.find((group) => group.selected)?.id ?? null,
    groups: rows.map(({ id, name, settings }) => ({ id, name, settings })),
  };
}

export async function selectPaperAccount(
  db: Pick<EntityManager, 'query'>,
  owner: string,
  id: string,
  onlyIfUnset = false,
) {
  const [row] = await db.query<{ id: string }[]>(
    `INSERT INTO ${selections} AS s (user_id, group_id)
     SELECT user_id, id FROM ${groups} WHERE user_id=$1 AND id=$2
     ON CONFLICT (user_id) DO UPDATE SET group_id=CASE WHEN $3 THEN s.group_id ELSE EXCLUDED.group_id END
     RETURNING group_id AS id`,
    [owner, id, onlyIfUnset],
  );
  if (!row) throw new TradeError('PAPER_GROUP_MISSING', 404);
  return row.id;
}
