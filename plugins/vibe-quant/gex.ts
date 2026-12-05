import { indexOptionSeries } from './option-families.js';

export const GEX_SPOT = 'SSE.000852';
export const gexScopes = ['near', 'next', 'both'] as const;
export type GexScope = (typeof gexScopes)[number];
export function isBinanceAnalytics(symbol: string) {
  return symbol === 'BINANCE.BTCUSDT' || symbol === 'BINANCE.ETHUSDT';
}
export function supportsGex(symbol: string) {
  return (
    isBinanceAnalytics(symbol) || indexOptionSeries(symbol)?.option === 'MO'
  );
}

/** Snapshot time is the end of the completed market minute, in epoch seconds. */
export interface GexSnapshot {
  currency?: 'USDT';
  asOf: number;
  expiries: string[];
  spot: number;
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
  atmIv: number | null;
  skew: number | null;
  atmGamma: number | null;
  atmContract: string | null;
  strikes: GexStrike[];
}

export interface GexStrike {
  strike: number;
  /** Sum of the signed contributions of covered legs, in yuan per 1% move. */
  net: number | null;
  covered: number;
  contracts: number;
}

export type GexResult = { snapshot: GexSnapshot } | { message: string };
