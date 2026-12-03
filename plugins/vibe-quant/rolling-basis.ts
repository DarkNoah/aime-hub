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
  rate: number;
  mean?: number;
  changeBp?: number;
  signal?: BasisSignal;
  provisional?: boolean;
}

export const defaultBasisReferences: Record<string, string> = {
  'CFFEX.IF': 'SSE.000300',
  'CFFEX.IH': 'SSE.000016',
  'CFFEX.IC': 'SSE.000905',
  'CFFEX.IM': 'SSE.000852',
};

export function basisProduct(symbol: string) {
  const match =
    /^([A-Za-z]+)\.([A-Za-z]+)\d{3,4}$/.exec(symbol) ??
    /^KQ\.m@([A-Za-z]+)\.([A-Za-z]+)$/.exec(symbol);
  return match && (match[1] + '.' + match[2]).toUpperCase();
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
  future: number;
  spot: number;
  high: number;
  low: number;
  provisional?: boolean;
}

export function rollingBasis(
  pairs: Pair[],
  minutes: number,
  priceTick: number,
): BasisMinute[] {
  const result: BasisMinute[] = [];
  let start = 0,
    sum = 0;
  const ranges: number[] = [];
  let rangeSum = 0;
  for (const [i, p] of pairs.entries()) {
    const previous = pairs[i - 1];
    if (
      !previous ||
      p.time - previous.time !== 60 ||
      p.contract !== previous.contract
    ) {
      start = i;
      sum = 0;
      rangeSum = 0;
    }
    const rate = ((p.spot - p.future) / p.spot) * 100;
    const point: BasisMinute = { time: p.time, contract: p.contract, rate };
    if (p.provisional) point.provisional = true;
    const n = i - start + 1;
    const prevClose = n > 1 ? previous.spot : p.spot;
    ranges[i] = Math.max(
      p.high - p.low,
      Math.abs(p.high - prevClose),
      Math.abs(p.low - prevClose),
    );
    rangeSum += ranges[i];
    if (n > 14) rangeSum -= ranges[i - 14];
    sum += rate;
    if (n > minutes) sum -= result[i - minutes].rate;
    if (n >= minutes) point.mean = sum / minutes;
    if (n > minutes) {
      point.changeBp = (rate - result[i - minutes].rate) * 100;
      const move = p.spot - pairs[i - minutes].spot;
      const atr = rangeSum / Math.min(n, 14);
      if (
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
