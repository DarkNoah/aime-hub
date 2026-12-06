import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import {
  paperLedger,
  paperPosition,
  type DemoPending,
  type PaperCloseResult,
} from '../../paper-trading.js';
import {
  accountFills,
  executePaperOrder,
  lockPaperAccount,
  TradeError,
  type PaperMarket,
} from './orders.js';

export async function closePaperPositions(
  db: DataSource,
  market: PaperMarket,
  owner: string,
  groupId: string,
  entryIds: string[],
): Promise<PaperCloseResult[]> {
  const requested = new Set(entryIds);
  const results: PaperCloseResult[] = [];
  const pending: {
    order: DemoPending;
    result: PaperCloseResult;
    remaining: number;
  }[] = [];
  await db.transaction(async (tx) => {
    const owned = await lockPaperAccount(tx, owner, groupId);
    const ledger = paperLedger(await accountFills(tx, groupId));
    // Positions are disjoint. Match only the lots present when the user clicked,
    // even if a strategy has since added to the same option position.
    for (const holding of ledger.positions) {
      const lots = holding.lots.filter(({ entry }) =>
        requested.delete(entry.id),
      );
      if (!lots.length) continue;
      const position = paperPosition(lots);
      try {
        const order = await executePaperOrder({
          tx,
          market,
          groupId,
          owned,
          ledger,
          position,
          input: { id: randomUUID(), entryId: position.entry.id },
        });
        if ('pending' in order) {
          // Demo positions always have a single opening lot.
          const result: PaperCloseResult = {
            entryId: position.entry.id,
            status: 'pending',
          };
          results.push(result);
          pending.push({ order, result, remaining: position.remaining });
        } else {
          for (const { entry } of lots)
            results.push({ entryId: entry.id, status: 'closed' });
        }
      } catch (error) {
        if (!(error instanceof TradeError)) throw error;
        for (const { entry } of lots)
          results.push({
            entryId: entry.id,
            status: 'failed',
            code: error.message,
          });
      }
    }
  });
  for (const entryId of requested)
    results.push({ entryId, status: 'failed', code: 'PAPER_POSITION_CHANGED' });

  // Exchange requests can only run once their reservations are committed.
  for (const { order, result, remaining } of pending) {
    try {
      const receipt = await market.demo!.finish(order);
      if (!('pending' in receipt))
        result.status = receipt.quantity < remaining ? 'partial' : 'closed';
    } catch (error) {
      if (!(error instanceof TradeError)) throw error;
      result.status = 'failed';
      result.code = error.message;
    }
  }
  return results;
}
