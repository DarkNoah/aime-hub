/** Rates are percentage points of spot. Positive values denote a discount. */
export type BasisSignal =
  | '上涨得到期货确认'
  | '警惕上涨乏力'
  | '关注止跌反弹'
  | '下跌得到期货确认'
  | '关注向上突破'
  | '关注向下突破';
export interface BasisMinute {
  time: number;
  contract: string;
  /** Opening time of the preceding paired bar in the same continuous run. */
  previousTime?: number;
  rate: number;
  basis?: number;
  means?: Record<number, number>;
  previousClose?: { date: string; basis: number; rate: number };
  mean?: number;
  changeBp?: number;
  signal?: BasisSignal;
  provisional?: boolean;
  spotCloseOnly?: boolean;
}

export const defaultBasisReferences: Record<string, string> = {
  'CFFEX.IF': 'SSE.000300',
  'CFFEX.IH': 'SSE.000016',
  'CFFEX.IC': 'SSE.000905',
  'CFFEX.IM': 'SSE.000852',
};

export const defaultBasisWindows = [5, 15, 30] as const;

export function basisProduct(symbol: string) {
  const match =
    /^([A-Za-z]+)\.([A-Za-z]+)\d{3,4}$/.exec(symbol) ??
    /^(?:KQ\.m|NEAR)@([A-Za-z]+)\.([A-Za-z]+)$/.exec(symbol);
  return match && (match[1] + '.' + match[2]).toUpperCase();
}

// Beijing time. A recess starts at the end of its last one-minute candle.
type Recess = readonly [start: number, reopen: number];
const financialRecesses: readonly Recess[] = [[11 * 60 + 30, 13 * 60]];
const commodityRecesses: readonly Recess[] = [
  [10 * 60 + 15, 10 * 60 + 30],
  [11 * 60 + 30, 13 * 60 + 30],
];
const commodityExchanges = new Set(['SHFE', 'INE', 'DCE', 'CZCE', 'GFEX']);
function basisRecesses(symbol: string): readonly Recess[] {
  const exchange = basisProduct(symbol)?.split('.')[0] ?? '';
  if (exchange === 'CFFEX') return financialRecesses;
  return commodityExchanges.has(exchange) ? commodityRecesses : [];
}

const beijingDayStart = (time: number) =>
  Math.floor((time + 8 * 3600) / 86400) * 86400 - 8 * 3600;

export function basisWarmupStart(symbol: string, from: number, count: number) {
  const day = beijingDayStart(from);
  let lower = from - count * 60;
  const recesses = basisRecesses(symbol);
  // Work backwards: skipping lunch can extend the window into an earlier recess.
  for (let i = recesses.length - 1; i >= 0; i--) {
    const [start, reopen] = recesses[i];
    const end = Math.min(from, day + reopen * 60);
    if (lower < end) lower -= Math.max(0, end - (day + start * 60));
  }
  return Math.max(1, lower);
}

function adjacentBasisMinutes(previous: Pair, current: Pair) {
  if (
    current.contract !== previous.contract ||
    current.contractRun !== previous.contractRun
  )
    return false;
  if (current.time === previous.time + 60) return true;
  const day = beijingDayStart(current.time);
  return basisRecesses(current.contract).some(
    ([start, reopen]) =>
      previous.time === day + (start - 1) * 60 &&
      current.time === day + reopen * 60,
  );
}

export function parseBasisReferences(input: string) {
  const pairs = { ...defaultBasisReferences };
  for (const line of input
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)) {
    const match =
      /^([A-Za-z]+\.[A-Za-z]+)\s*=\s*([A-Za-z][A-Za-z0-9_]*\.[A-Za-z0-9_.-]+)$/.exec(
        line,
      );
    if (!match)
      throw new Error('现货配对请按「交易所.期货品种=现货代码」逐行填写');
    pairs[match[1].toUpperCase()] = match[2];
  }
  return pairs;
}

interface Pair {
  time: number;
  contract: string;
  contractRun?: number;
  future: number;
  spot: number;
  high: number;
  low: number;
  provisional?: boolean;
  spotCloseOnly?: boolean;
}

export function rollingBasis(
  pairs: Pair[],
  minutes: number,
  priceTick: number,
  windows: readonly number[] = defaultBasisWindows,
): BasisMinute[] {
  const result: BasisMinute[] = [];
  const periods = [...new Set([minutes, ...windows])];
  const sums = periods.map(() => 0);
  let start = 0;
  const ranges: number[] = [];
  let rangeSum = 0;
  let lastCloseOnly = -Infinity;
  for (const [i, p] of pairs.entries()) {
    const previous = pairs[i - 1];
    const basis = p.spot - p.future;
    const rate = (basis / p.spot) * 100;
    const point: BasisMinute = {
      time: p.time,
      contract: p.contract,
      basis,
      rate,
    };
    if (previous && adjacentBasisMinutes(previous, p)) {
      point.previousTime = previous.time;
    } else {
      start = i;
      sums.fill(0);
      rangeSum = 0;
    }
    if (p.provisional) point.provisional = true;
    if (p.spotCloseOnly) {
      point.spotCloseOnly = true;
      lastCloseOnly = i;
    }
    const n = i - start + 1;
    const prevClose = n > 1 ? previous.spot : p.spot;
    ranges[i] = Math.max(
      p.high - p.low,
      Math.abs(p.high - prevClose),
      Math.abs(p.low - prevClose),
    );
    rangeSum += ranges[i];
    if (n > 14) rangeSum -= ranges[i - 14];
    for (const [j, period] of periods.entries()) {
      sums[j] += rate;
      if (n > period) sums[j] -= result[i - period].rate;
      if (n >= period) {
        const mean = sums[j] / period;
        if (period === minutes) point.mean = mean;
        if (windows.includes(period)) (point.means ??= {})[period] = mean;
      }
    }
    if (n > minutes) {
      point.changeBp = (rate - result[i - minutes].rate) * 100;
      const move = p.spot - pairs[i - minutes].spot;
      const atr = rangeSum / Math.min(n, 14);
      if (
        // TDX historical minute pages have no highs/lows for ATR signals.
        (lastCloseOnly < start || i - lastCloseOnly >= 14) &&
        Math.abs(point.changeBp) > Math.max(1, (priceTick / p.spot) * 10000)
      ) {
        const strong = point.changeBp < 0;
        point.signal =
          move > atr
            ? strong
              ? '上涨得到期货确认'
              : '警惕上涨乏力'
            : move < -atr
              ? strong
                ? '关注止跌反弹'
                : '下跌得到期货确认'
              : strong
                ? '关注向上突破'
                : '关注向下突破';
      }
    }
    result.push(point);
  }
  return result;
}

export function basisChangeLabel(point: BasisMinute) {
  const change = point.changeBp;
  if (change === undefined) return '';
  if (Math.abs(change) < 0.005) return '升贴水持平';
  const side = point.rate >= 0 ? '贴水' : '升水';
  const prior = point.rate - change / 100;
  const label =
    prior * point.rate < 0
      ? point.rate > 0
        ? '升水转贴水'
        : '贴水转升水'
      : point.rate === 0
        ? '回到平水'
        : side + (Math.abs(point.rate) > Math.abs(prior) ? '扩大' : '收敛');
  return label + ' ' + Math.abs(change).toFixed(2) + ' bp';
}
