import { shanghaiDay } from '../../paper-trading.js';
import type { Engine } from '../../shared.js';
import type { FeedBatch } from '../sdk/feed.js';

export interface PaperCheckpoint {
  state?: Record<string, unknown>;
  seen?: Record<string, string>;
  lastOrders?: unknown[];
  gap?: boolean;
  since?: number;
}

/** The collector also emits initial history, corrections and overlapping tick windows.
 * Only distinct live observations can cause a paper order or a user turn. */
export function marketFrame(
  batches: FeedBatch[],
  engine: Engine,
  since: number,
  seen: Record<string, string>,
  now: number,
) {
  const market: Required<FeedBatch> = {
    cursor: '',
    receivedAt: 0,
    quotes: [],
    ticks: [],
    bars: [],
    orderBooks: [],
  };
  const fresh = (time: number) =>
    time >= Math.max(since, now - 90) && time <= now + 2;
  function changed(key: string, version: string) {
    if (seen[key] === version) return false;
    seen[key] = version;
    return true;
  }
  for (const batch of batches) {
    if (!fresh(batch.receivedAt)) continue;
    const size =
      market.quotes.length +
      market.orderBooks.length +
      market.ticks.length +
      market.bars.length;
    for (const row of batch.quotes) {
      const dated =
        engine === 'tdx' && shanghaiDay(row.time) === shanghaiDay(now);
      if (
        (dated || fresh(row.time)) &&
        row.time >= Number(seen['qt:' + row.symbol] ?? 0) &&
        changed('q:' + row.symbol, JSON.stringify(row))
      ) {
        seen['qt:' + row.symbol] = String(row.time);
        market.quotes.push(row);
      }
    }
    for (const row of batch.orderBooks ?? []) {
      if (
        fresh(row.sourceTime ?? row.receivedAt) &&
        changed('d:' + row.symbol, row.snapshotId)
      )
        market.orderBooks.push(row);
    }
    for (const row of batch.ticks ?? []) {
      const key = 't:' + row.symbol;
      const stamp =
        row.timeNs.padStart(20, '0') + '/' + row.tickId.padStart(20, '0');
      if (fresh(Number(row.timeNs) / 1e9) && stamp > (seen[key] ?? '')) {
        seen[key] = stamp;
        market.ticks.push(row);
      }
    }
    for (const row of [...batch.bars].sort((a, b) => a.time - b.time)) {
      const key = 'b:' + row.symbol + ':' + row.duration;
      const end = row.time + row.duration;
      if (
        row.duration < 86400 &&
        end <= batch.receivedAt &&
        fresh(end) &&
        row.time > Number(seen[key] ?? 0)
      ) {
        seen[key] = String(row.time);
        market.bars.push(row);
      }
    }
    if (
      size !==
      market.quotes.length +
        market.orderBooks.length +
        market.ticks.length +
        market.bars.length
    ) {
      market.receivedAt = batch.receivedAt;
      market.cursor = batch.cursor;
    }
  }
  return market.quotes.length ||
    market.ticks.length ||
    market.bars.length ||
    market.orderBooks.length
    ? market
    : undefined;
}
