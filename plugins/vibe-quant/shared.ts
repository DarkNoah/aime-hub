export type InstrumentKind =
  'stock' | 'future' | 'option' | 'continuous' | 'crypto';
export type Engine = 'tqsdk' | 'tushare' | 'tdx' | 'binance';
export const NEAR_PREFIX = 'NEAR@';
export const isNearIndex = (symbol: string) =>
  /^NEAR@CFFEX\.(IM|IH|IF)$/.test(symbol);
export const MAIN_PREFIX = 'KQ.m@';

/** Weighted indices do not have a single dated contract. */
export function continuousFamily(symbol: string) {
  if (symbol.startsWith(MAIN_PREFIX)) return symbol.slice(MAIN_PREFIX.length);
  if (symbol.startsWith(NEAR_PREFIX)) return symbol.slice(NEAR_PREFIX.length);
  return undefined;
}
export const isPerpetual = (symbol: string) =>
  symbol.startsWith('BINANCE.') && symbol.endsWith('-PERP');
export const marketDayOffset = (symbol: string) =>
  isPerpetual(symbol) ? 0 : 8 * 3600;
export interface Instrument {
  symbol: string;
  name: string;
  kind: InstrumentKind;
  exchange: string;
  product: string;
  priceTick: number;
  /** Public Binance exchangeInfo limits for a market order in base-asset units. */
  cryptoRules?: {
    step: number;
    min: number;
    max: number;
    minNotional: number;
    maxNotional?: number;
  };
  underlying: string;
  assetClass?: 'stock' | 'index' | 'fund';
  optionRight?: 'C' | 'P';
  strike?: number;
  volumeMultiple?: number;
  expiryDay?: string;
  expired: boolean;
  /** Present in paged market-search results when stored bars can be opened. */
  localHistory?: boolean;
  /** Only historical data is available, including when catalog metadata is absent. */
  historyOnly?: boolean;
}
export interface WatchItem extends Instrument {
  enabled: boolean;
}
export interface Quote {
  symbol: string;
  time: number;
  last: number | null;
  preClose: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  volume: number | null;
  amount: number | null;
  openInterest: number | null;
  bid: number | null;
  ask: number | null;
  underlying: string;
}
/** One observed depth snapshot; array index 0 is the best bid/ask. Times are epoch seconds. */
export interface OrderBook {
  snapshotId: string;
  symbol: string;
  sourceTime: number | null;
  receivedAt: number;
  timePrecision: 'exchange' | 'unknown';
  bidPrices: (number | null)[];
  bidVolumes: (number | null)[];
  askPrices: (number | null)[];
  askVolumes: (number | null)[];
  volumeUnit: 'share' | 'source';
  underlying: string;
}
export interface Bar {
  /** Exchange publication time, in milliseconds, when supplied by the live feed. */
  sourceEventAtMs?: number;
  symbol: string;
  duration: number;
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Per-candle turnover in the quote currency; absent/null when the source or stored history lacks it. */
  amount?: number | null;
  /** TqSdk close_oi at the end of this minute, when supplied. */
  openInterest?: number | null;
}
export interface BarWindow {
  bars: Bar[];
  targetTime: number | null;
  priceTick?: number;
  basisSpot?: string;
}
export const BAR_PAGE_SIZE = 1000;
export const BAR_JUMP_RADIUS = 100;
/** SDK market snapshot, not an individual execution. UInt64 values use decimal strings. */
export interface Tick {
  symbol: string;
  tickId: string;
  timeNs: string;
  tradingDay: string;
  receivedAt: number;
  last: number | null;
  volume: number | null;
  amount: number | null;
  openInterest: number | null;
  bid: number | null;
  bidVolume: number | null;
  ask: number | null;
  askVolume: number | null;
  priceTick: number | null;
  volumeMultiple: number | null;
  volumeUnit: 'source';
}
export interface TickVolumeValidation {
  symbol: string;
  tradingDay: string;
  checkedAt: string;
  state: 'empty' | 'partial' | 'consistent' | 'warning';
  message: string;
  rows: number;
  firstTimeNs: string | null;
  lastTimeNs: string | null;
  baselineVolume: number | null;
  lastVolume: number | null;
  observedVolume: number;
  gapVolume: number;
  sequenceGaps: number;
  volumeRegressions: number;
  amountRegressions: number;
  invalidRows: number;
  checkedMinutes: number;
  mismatchedMinutes: number;
  uncheckedMinutes: number;
}
export interface SyncStatus {
  engine: Engine;
  state: 'starting' | 'syncing' | 'closed' | 'idle' | 'error' | 'standby';
  message: string;
  updatedAt: string | null;
  lastWriteAt: string | null;
  lastReceivedAt: string | null;
  clickhouseReadOnly: boolean;
  subscriptions: number;
  active: number;
  catalogCount: number;
  beforeOpenMinutes: number;
  afterCloseMinutes: number;
  tickValidation?: TickVolumeValidation[];
  tickValidationError?: string | null;
}
// API identifier for calendar months, not a fixed 30-day aggregation window.
export const MONTH_DURATION = 2592000;
const MINUTE_DURATIONS = [60, 180, 300, 900, 1800, 3600] as const;
export const DURATIONS = [...MINUTE_DURATIONS, 86400, MONTH_DURATION] as const;
/** Chart aggregation also supports periods that strategy execution does not. */
export const CHART_DURATIONS = [
  ...MINUTE_DURATIONS,
  7200,
  10800,
  14400,
  86400,
  MONTH_DURATION,
] as const;
export const durationLabel = (duration: number) =>
  duration === MONTH_DURATION
    ? '月线'
    : duration === 86400
      ? '日线'
      : duration > 3600 && duration < 86400 && duration % 3600 === 0
        ? `${duration / 3600} 小时`
        : `${duration / 60} 分钟`;
export const KIND_LABELS: Record<InstrumentKind, string> = {
  stock: '股票 / 指数',
  future: '期货',
  option: '期权合约',
  continuous: '主连',
  crypto: '加密货币现货',
};

export function instrumentKindLabel(item: Instrument) {
  return item.symbol.startsWith(NEAR_PREFIX) ? '近月' : KIND_LABELS[item.kind];
}
