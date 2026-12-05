import {
  marketDayOffset,
  MONTH_DURATION,
  type Bar,
  type Engine,
} from '../shared.js';

export function derivedPeriod(duration: number, limit = 1000, engine?: Engine) {
  if (engine === 'binance' && [7200, 10800, 14400].includes(duration))
    return { source: 3600, limit: limit * (duration / 3600) + 1 };
  if (engine === 'binance' && [300, 900, 1800].includes(duration))
    return { source: 60, limit: limit * (duration / 60) + 1 };
  if (duration === 180) return { source: 60, limit: limit * 3 + 1 };
  if (duration === 7200 || duration === 10800 || duration === 14400)
    return { source: 60, limit: limit * (duration / 60) + 1 };
  if (duration === MONTH_DURATION)
    return { source: 86400, limit: limit * 31 + 1 };
  return undefined;
}

function monthStart(time: number, symbol: string, monthsAhead: number) {
  const offset = marketDayOffset(symbol);
  const local = new Date((time + offset) * 1000);
  return (
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + monthsAhead, 1) /
      1000 -
    offset
  );
}

export function periodStart(time: number, duration: number, symbol = '') {
  if (duration !== MONTH_DURATION)
    return Math.floor(time / duration) * duration;
  return monthStart(time, symbol, 0);
}

export function nextPeriodStart(time: number, duration: number, symbol = '') {
  if (duration !== MONTH_DURATION)
    return periodStart(time, duration) + duration;
  return monthStart(time, symbol, 1);
}

/** Input is one symbol's chronological, deduplicated source bars. */
export function aggregateBars(
  bars: Bar[],
  duration: number,
  limit = 1000,
  forward = false,
): Bar[] {
  const result: Bar[] = [];
  for (const bar of bars) {
    const time = periodStart(bar.time, duration, bar.symbol);
    const previous = result.at(-1);
    if (previous?.time === time) {
      previous.high = Math.max(previous.high, bar.high);
      previous.low = Math.min(previous.low, bar.low);
      previous.close = bar.close;
      previous.volume += bar.volume;
      if (previous.amount !== undefined || bar.amount !== undefined)
        previous.amount =
          previous.amount != null &&
          bar.amount != null &&
          Number.isFinite(previous.amount) &&
          Number.isFinite(bar.amount)
            ? previous.amount + bar.amount
            : null;
    } else {
      result.push({ ...bar, duration, time });
    }
  }
  // The source query includes an extra bar so the truncated edge period is
  // outside the returned page, in either query direction.
  return forward ? result.slice(0, limit) : result.slice(-limit);
}
