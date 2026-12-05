import type { DataSource } from 'typeorm';
import {
  paperLedger,
  type PaperFill,
  type PaperRecordsPage,
} from '../../paper-trading.js';
import { ReadCache } from '../read-cache.js';
import {
  accountFills,
  fillColumns,
  fills,
  groups,
  TradeError,
} from './orders.js';

const pageSize = 20;

// Fills are appended under the account lock. A new sequence or a cleared
// account invalidates the ledger used to annotate historical fills.
export function paperRecordReader(database: DataSource) {
  const ledgers = new ReadCache<{
    total: number;
    ledger: ReturnType<typeof paperLedger>;
  }>(60_000, 16);
  return (
    owner: string,
    groupId: string,
    query: {
      page: number;
      through?: number;
      orderId?: string;
    },
  ): Promise<PaperRecordsPage> =>
    database.transaction('REPEATABLE READ', async (tx) => {
      const [group] = await tx.query<
        { sequence: string | null; confirmed: string | null }[]
      >(
        `SELECT (SELECT max(sequence) FROM ${fills} WHERE group_id=g.id) AS sequence, receipt.id AS confirmed
         FROM ${groups} g
         LEFT JOIN ${fills} receipt ON receipt.group_id=g.id AND receipt.id=$3
         WHERE g.id=$1 AND g.user_id=$2`,
        [groupId, owner, query.orderId ?? null],
      );
      if (!group) throw new TradeError('PAPER_GROUP_MISSING', 404);
      const { total, ledger } = await ledgers.read(
        groupId + '/' + group.sequence,
        async () => {
          const entries = await accountFills(tx, groupId);
          return { total: entries.length, ledger: paperLedger(entries) };
        },
      );
      // Older pages stay anchored to the count seen on the first page while
      // new fills arrive. Holdings and account totals still use the live ledger.
      const visible = Math.min(total, query.through ?? total);
      const pages = Math.max(1, Math.ceil(visible / pageSize));
      const page = Math.min(query.page, pages);
      const rows = await tx.query<{ fill: PaperFill }[]>(
        `SELECT ${fillColumns} FROM ${fills} WHERE group_id=$1
         ORDER BY sequence DESC LIMIT $2 OFFSET $3`,
        [groupId, pageSize, total - visible + (page - 1) * pageSize],
      );
      const { positions, realized, fees, openCapital, crypto } = ledger;
      return {
        page,
        pages,
        total: visible,
        confirmedOrderId: group.confirmed,
        records: rows.map(({ fill }) => ({
          fill,
          realizedPnl:
            (fill.entryId
              ? ledger.realizedByClose
              : ledger.realizedByEntry
            ).get(fill.id) ?? null,
        })),
        ledger: { positions, realized, fees, openCapital, crypto },
      };
    });
}
