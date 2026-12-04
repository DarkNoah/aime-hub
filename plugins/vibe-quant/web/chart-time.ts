import type { Bar } from '../shared';

export function barIndexAtOrBefore(bars: readonly Bar[], time: number) {
  let low = 0;
  let high = bars.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (bars[middle].time <= time) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

// Storage, paging and drawing anchors keep bar starts. Intraday chart times use
// period ends; daily/monthly bars retain their trading-date/calendar labels.
function labelOffset(duration: number) {
  return duration > 0 && duration < 86400 ? duration : 0;
}

export function barLabelTime(time: number, duration: number) {
  return time + labelOffset(duration);
}

export function barStartTime(labelTime: number, duration: number) {
  return labelTime - labelOffset(duration);
}
