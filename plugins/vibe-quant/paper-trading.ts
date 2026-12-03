import { isIndexSymbol } from './signal-types.js';
import type { Engine, Instrument, InstrumentKind } from './shared.js';

export type PaperKind = Exclude<InstrumentKind, 'continuous'>;
export function paperFutureProduct(symbol: string) {
  const match =
    /^(?:KQ\.[im]@([A-Z]+\.[A-Za-z]+)|([A-Z]+\.[A-Za-z]+)\d{3,4})$/.exec(
      symbol,
    );
  return (match?.[1] ?? match?.[2])?.toUpperCase();
}
export function paperTradable(
  item: Instrument,
): item is Instrument & { kind: PaperKind } {
  return (
    !item.expired &&
    !item.historyOnly &&
    item.kind !== 'continuous' &&
    !isIndexSymbol(item.symbol) &&
    (!item.assetClass || item.assetClass === 'stock')
  );
}
export type PaperSide = 'long' | 'short';
export interface PaperGroup {
  id: string;
  name: string;
}
export interface PaperFill {
  id: string;
  entryId: string | null;
  engine: Engine;
  symbol: string;
  name: string;
  kind: PaperKind;
  side: PaperSide;
  quantity: number;
  multiplier: number;
  price: number;
  entryPrice: number;
  time: number;
  quoteTime: number;
}
export interface PaperMark {
  symbol: string;
  price: number;
  time: number;
  buy: number | null;
  sell: number | null;
  executionTime: number;
  validUntil: number;
}
export interface PaperPosition {
  entry: PaperFill;
  remaining: number;
}
export function paperPnl(
  entry: Pick<PaperFill, 'entryPrice' | 'side' | 'multiplier'>,
  quantity: number,
  price: number,
) {
  return (
    (price - entry.entryPrice) *
    quantity *
    entry.multiplier *
    (entry.side === 'long' ? 1 : -1)
  );
}
export function paperLedger(fills: PaperFill[]) {
  const positions = new Map<string, PaperPosition>();
  let realized = 0;
  let basis = 0;
  for (const fill of fills) {
    if (fill.entryId === null) {
      positions.set(fill.id, { entry: fill, remaining: fill.quantity });
      basis += fill.price * fill.quantity * fill.multiplier;
    } else {
      const position = positions.get(fill.entryId)!;
      position.remaining -= fill.quantity;
      realized += paperPnl(fill, fill.quantity, fill.price);
    }
  }
  return {
    positions: [...positions.values()].filter((p) => p.remaining > 0),
    realized,
    basis,
  };
}
export function shanghaiDay(seconds: number) {
  return Math.floor((seconds + 8 * 3600) / 86400);
}
export function executionPrice(
  mark: PaperMark | undefined,
  side: PaperSide,
  closing: boolean,
  now: number,
) {
  if (!mark || now >= mark.validUntil) return null;
  return (side === 'long') !== closing ? mark.buy : mark.sell;
}
