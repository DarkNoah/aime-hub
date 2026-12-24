import {
  NEAR_PREFIX,
  type Bar,
  type Engine,
  type Instrument,
} from '../../shared.js';
import { nearIndexResolver, type CalendarLoader } from '../near-index.js';
import { dateAt, midnight } from '../trades/types.js';
import { historicalInstrument } from '../symbols.js';
import type { MarketStore } from '../clickhouse.js';
import type { RawSnapshot } from './snapshot.js';
import { MAX_BACKTEST_BARS } from './limits.js';

export interface NearLeg {
  underlying: string;
  time: number;
  minutes: Bar[];
}

// Only the trading dates present in the requested archive can introduce a
// contract. In particular, a weekend start needs no quote from the weekend.
export async function nearLegs(
  item: Instrument,
  minutes: Bar[],
  start: number,
  end: number,
  signal: AbortSignal,
  calendar?: CalendarLoader,
) {
  const resolve = await nearIndexResolver(
    item.symbol,
    undefined,
    signal,
    Date.now() / 1000,
    calendar,
  );
  const legs: NearLeg[] = [];
  let date = '';
  for (const row of minutes) {
    if (row.time < start || row.time + 60 > end) continue;
    const day = dateAt(row.time);
    if (day !== date) {
      date = day;
      const underlying = resolve(date);
      if (!underlying)
        throw new Error(
          `${item.symbol} 在 ${date} 缺少可核实的近月交易日或交割日映射`,
        );
      if (legs.at(-1)?.underlying !== underlying) {
        if (legs.length >= 24)
          throw new Error('单次回测最多包含 24 个实际合约，请缩短时间范围');
        legs.push({
          underlying,
          time: Math.max(start, midnight(date)),
          minutes: [],
        });
      }
    }
    legs.at(-1)!.minutes.push(row);
  }
  if (!legs.length)
    throw new Error(`${item.symbol} 在所选回测区间内没有已收盘的近月分钟线`);
  return legs;
}

// A newly subscribed near series can include minutes before the first saved quote.
// Resolve only days with closed bars and avoid paging through every historical tick.
export async function monitorNearMappings(
  store: MarketStore,
  engine: Engine,
  symbol: string,
  start: number,
  end: number,
  signal: AbortSignal,
  calendar?: CalendarLoader,
) {
  const days = await store.rows<{ first: number }>(
    `SELECT toFloat64(min(time)) AS first FROM ${store.table('bars')} FINAL
     WHERE engine={engine:String} AND symbol={symbol:String} AND duration=60
       AND time >= {start:Float64} AND time + 60 <= {end:Float64}
     GROUP BY intDiv(time + 28800, 86400) ORDER BY first`,
    { engine, symbol, start: String(start), end: String(end) },
  );
  const mappings: { time: number; underlying: string }[] = [];
  if (!days.length) return mappings;
  const resolve = await nearIndexResolver(
    symbol,
    undefined,
    signal,
    Date.now() / 1000,
    calendar,
  );
  const sessions = days.map(({ first }) => ({ first, date: dateAt(first) }));
  // A missing calendar day must not extend yesterday's contract across expiry.
  // Only trust a dated quote from that session, from its observation onward.
  const observed = new Map<string, { time: number; underlying: string }>();
  if (sessions.some(({ date }) => resolve(date) === undefined)) {
    const family = symbol.slice(NEAR_PREFIX.length);
    const rows = await store.rows<{ first: number; contract: string }>(
      `SELECT min(time) AS first, argMin(underlying, time) AS contract
       FROM ${store.table('quotes')} FINAL
       WHERE engine={engine:String} AND symbol={symbol:String}
         AND time >= {start:Float64} AND time < {end:Float64} AND underlying != ''
       GROUP BY intDiv(toUInt64(time) + 28800, 86400)`,
      {
        engine,
        symbol,
        start: String(midnight(sessions[0].date)),
        end: String(end),
      },
    );
    for (const { first, contract } of rows) {
      if (
        contract.startsWith(family) &&
        /^\d{2}(0[1-9]|1[0-2])$/.test(contract.slice(family.length))
      )
        observed.set(dateAt(first), { time: first, underlying: contract });
    }
  }
  const add = (time: number, underlying: string) => {
    if (mappings.at(-1)?.underlying !== underlying)
      mappings.push({ time, underlying });
  };
  for (const { date, first } of sessions) {
    const time = Math.max(start, midnight(date));
    const contract = resolve(date);
    const quote = contract === undefined ? observed.get(date) : undefined;
    if (quote) {
      if (quote.time >= first + 60) add(time, '');
      add(Math.max(time, quote.time), quote.underlying);
    } else add(time, contract ?? '');
  }
  return mappings;
}

export function nearContractInstrument(
  item: Instrument,
  contract: string,
  known?: Instrument,
): Instrument {
  if (known) {
    if (known.kind !== 'future' || known.symbol !== contract)
      throw new Error('近月必须映射到同品种期货合约');
    return known;
  }
  // Delisted futures can predate the local instrument catalog.
  return {
    ...historicalInstrument(contract),
    priceTick: item.priceTick,
    volumeMultiple: item.volumeMultiple,
  };
}

// NEAR is an unadjusted copy of the dated contract over its own leg.
// Preserve any separately recorded execution bar and never fill outside that leg.
export function addNearExecutionBars(snapshot: RawSnapshot, legs: NearLeg[]) {
  const existing = new Map(
    legs.map((leg) => [leg.underlying, new Set<number>()]),
  );
  for (const bar of snapshot.bars)
    if (bar.duration === 60) existing.get(bar.symbol)?.add(bar.time);
  for (const leg of legs) {
    const seen = existing.get(leg.underlying)!;
    for (const row of leg.minutes) {
      if (seen.has(row.time)) continue;
      if (snapshot.bars.length >= MAX_BACKTEST_BARS)
        throw new Error('单次回测最多 500,000 根数据 K 线，请缩短区间');
      snapshot.bars.push({ ...row, symbol: leg.underlying });
      seen.add(row.time);
      snapshot.near_execution_minutes =
        (snapshot.near_execution_minutes ?? 0) + 1;
    }
  }
}
