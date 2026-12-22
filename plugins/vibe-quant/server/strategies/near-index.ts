import type { Bar, Instrument } from '../../shared.js';
import { nearIndexResolver, type CalendarLoader } from '../near-index.js';
import { dateAt, midnight } from '../trades/types.js';
import { historicalInstrument } from '../symbols.js';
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
