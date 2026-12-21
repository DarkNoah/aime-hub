import type { DataSource } from 'typeorm';
import {
  paperExitAllocations,
  paperLedger,
  type PaperFill,
  type PaperRecordsPage,
  type PaperTradeRecord,
} from '../../paper-trading.js';
import { ReadCache } from '../read-cache.js';
import { accountFills, fills, groups, TradeError } from './orders.js';

const pageSize = 20;

export function paperTradeRecords(fills: PaperFill[]) {
  const { positions, realized, fees, openCapital, crypto, realizedByEntry } =
    paperLedger(fills);
  const byEntry = new Map<string, PaperTradeRecord>();
  for (const fill of fills) {
    if (fill.entryId === null) {
      byEntry.set(fill.id, {
        fill,
        exits: [],
        realizedPnl: realizedByEntry.get(fill.id) ?? null,
      });
      continue;
    }
    for (const { entryId, quantity } of paperExitAllocations(fill)) {
      const share = quantity / fill.quantity;
      byEntry.get(entryId)!.exits.push({
        id: fill.id,
        time: fill.time,
        price: fill.price,
        quantity,
        reason: fill.reason,
        fee: (fill.fee ?? 0) * share,
        commissions: fill.commissions?.map(({ asset, amount }) => ({
          asset,
          amount: amount * share,
        })),
      });
    }
  }
  return {
    records: Array.from(byEntry.values()),
    ledger: { positions, realized, fees, openCapital, crypto },
  };
}

// Fills are appended under the account lock. A new sequence or a cleared
// account invalidates both the records and the ledger.
export function paperRecordReader(database: DataSource) {
  const ledgers = new ReadCache<ReturnType<typeof paperTradeRecords>>(
    60_000,
    16,
  );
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
      const { records, ledger } = await ledgers.read(
        groupId + '/' + group.sequence,
        async () => paperTradeRecords(await accountFills(tx, groupId)),
      );
      // Anchor older pages by opening sequence. Later exits update their
      // original records without moving them between pages.
      const visible = Math.min(records.length, query.through ?? records.length);
      const pages = Math.max(1, Math.ceil(visible / pageSize));
      const page = Math.min(query.page, pages);
      const end = visible - (page - 1) * pageSize;
      return {
        page,
        pages,
        total: visible,
        confirmedOrderId: group.confirmed,
        records: records.slice(Math.max(0, end - pageSize), end).reverse(),
        ledger,
      };
    });
}
