import { MONTH_DURATION } from './shared.js';

export interface FootprintLevel {
  price: number;
  sell: number;
  buy: number;
  unknown: number;
}
/** Some historical instruments have a coarser catalog tick than their prints. */
export function footprintStep(levels: readonly FootprintLevel[], tick: number) {
  let step = tick;
  for (let i = 1; i < levels.length; i++)
    step = Math.min(step, levels[i].price - levels[i - 1].price);
  return step;
}
export interface FootprintBar {
  time: number;
  levels: FootprintLevel[];
}
export interface FootprintData {
  bars: FootprintBar[];
  warnings: string[];
}

// Limit a single viewport request while keeping each requested candle intact.
export const FOOTPRINT_MAX_BARS = 300;
export const FOOTPRINT_WINDOW = 14 * 86400;
/** Request the newest visible candles first, without splitting a candle. */
export function footprintWindows(starts: readonly number[], duration: number) {
  const windows: number[][] = [];
  for (let end = starts.length; end > 0;) {
    let first = end - 1;
    while (
      duration !== MONTH_DURATION &&
      first > 0 &&
      end - first < FOOTPRINT_MAX_BARS &&
      starts[end - 1] - starts[first - 1] <= FOOTPRINT_WINDOW
    )
      first--;
    windows.push(starts.slice(first, end));
    end = first;
  }
  return windows;
}
