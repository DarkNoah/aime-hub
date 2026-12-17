import { indexOptionFamily } from './option-families.js';
import type { Engine } from './shared.js';

export const gexUnavailable =
  'GEX 支持上证 50、沪深 300、中证 1000 指数及对应期货和主连（需天勤期权数据），以及 Binance BTC、ETH。';
export const gexScopes = ['near', 'next', 'both'] as const;
export type GexScope = (typeof gexScopes)[number];
export const atmIvScopes = ['near', 'next'] as const;
export type AtmIvScope = (typeof atmIvScopes)[number];

export interface AtmIvPoint {
  /** Chart bar start time in epoch seconds (matches Bar.time). */
  time: number;
  /** Selected-tenor ATM IV in percent, distance-weighted across bracketing strikes. */
  iv: number;
  /** Option expiry day (YYYY-MM-DD) or ISO timestamp used at this bar. */
  expiry: string;
}

export interface AtmIvSeries {
  points: AtmIvPoint[];
  message?: string;
}
export function isBinanceAnalytics(symbol: string) {
  return symbol === 'BINANCE.BTCUSDT' || symbol === 'BINANCE.ETHUSDT';
}
export function supportsGex(symbol: string, engines?: readonly Engine[]) {
  if (isBinanceAnalytics(symbol))
    return !engines || engines.includes('binance');
  return (!engines || engines.includes('tqsdk')) && !!indexOptionFamily(symbol);
}

/** Snapshot time is the end of the completed market minute, in epoch seconds. */
export interface GexSnapshot {
  currency?: 'USDT';
  asOf: number;
  expiries: string[];
  spot: number;
  /** Chart price at the snapshot minute. Equals spot on a cash index. */
  future: number;
  covered: number;
  contracts: number;
  /** Signed yuan of delta-equivalent notional per 1% move in the index. */
  call: number | null;
  put: number | null;
  /** All three levels are in index points, before the futures basis adjustment. */
  callWall: number | null;
  putWall: number | null;
  flip: number | null;
  /** Contributing options at each winning strike, in expiry order. */
  callWallContracts: GexWallContract[];
  putWallContracts: GexWallContract[];
  /** Near-tenor ATM IV in percent, distance-weighted across the two strikes bracketing forward. */
  atmIv: number | null;
  /** +25Δ call IV minus −25Δ put IV, in volatility percentage points. */
  skew: number | null;
  atmGamma: number | null;
  atmContract: string | null;
  strikes: GexStrike[];
}

export interface GexWallContract {
  symbol: string;
  expiry: string;
  /** Signed contribution per 1% move, in the snapshot currency. */
  exposure: number;
}

export interface GexStrike {
  strike: number;
  /** Sum of the signed contributions of covered legs, in yuan per 1% move. */
  net: number | null;
  covered: number;
  contracts: number;
}

export type GexResult = { snapshot: GexSnapshot } | { message: string };
