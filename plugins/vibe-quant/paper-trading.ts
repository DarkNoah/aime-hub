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
  strategyId?: string;
  strategyName?: string;
  signalDirection?: PaperSide;
  id: string;
  entryId: string | null;
  /** FIFO matches when one sale consumes multiple opening fills. */
  allocations?: { entryId: string; quantity: number }[];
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
interface PaperLot {
  entry: PaperFill;
  remaining: number;
}
type PaperCost = Pick<PaperFill, 'entryPrice' | 'side' | 'multiplier'>;
export interface PaperPosition extends PaperLot {
  lots: PaperLot[];
  cost: PaperCost;
}
export function paperPnl(entry: PaperCost, quantity: number, price: number) {
  return (
    (price - entry.entryPrice) *
    quantity *
    entry.multiplier *
    (entry.side === 'long' ? 1 : -1)
  );
}

function lotCost(lots: PaperLot[]) {
  if (lots.length === 1) {
    const { entry, remaining } = lots[0];
    return {
      remaining,
      cost: {
        side: entry.side,
        entryPrice: entry.price,
        multiplier: entry.multiplier,
      },
    };
  }
  let quantity = 0;
  let units = 0;
  let totalCost = 0;
  for (const { entry, remaining } of lots) {
    quantity += remaining;
    const lotUnits = remaining * entry.multiplier;
    units += lotUnits;
    totalCost += lotUnits * entry.price;
  }
  return {
    remaining: quantity,
    cost: {
      side: lots[0].entry.side,
      entryPrice: totalCost / units,
      multiplier: units / quantity,
    },
  };
}

export function paperCloseLots(position: PaperPosition, quantity: number) {
  if (
    !Number.isSafeInteger(quantity) ||
    quantity <= 0 ||
    quantity > position.remaining
  )
    return;
  if (quantity === position.remaining)
    return { lots: position.lots, cost: position.cost };
  const matched: PaperLot[] = [];
  let needed = quantity;
  for (const lot of position.lots) {
    const take = Math.min(lot.remaining, needed);
    matched.push({ entry: lot.entry, remaining: take });
    needed -= take;
    if (!needed) break;
  }
  return { lots: matched, cost: lotCost(matched).cost };
}

export function paperLedger(fills: PaperFill[]) {
  const lots = new Map<string, PaperLot>();
  const realizedByEntry = new Map<string, number>();
  let realized = 0;
  let basis = 0;
  for (const fill of fills) {
    if (fill.entryId === null) {
      lots.set(fill.id, { entry: fill, remaining: fill.quantity });
      basis += fill.price * fill.quantity * fill.multiplier;
    } else {
      for (const match of fill.allocations ?? [
        { entryId: fill.entryId, quantity: fill.quantity },
      ]) {
        const lot = lots.get(match.entryId)!;
        lot.remaining -= match.quantity;
        const pnl = paperPnl(lot.entry, match.quantity, fill.price);
        realizedByEntry.set(
          match.entryId,
          (realizedByEntry.get(match.entryId) ?? 0) + pnl,
        );
        realized += pnl;
      }
    }
  }
  const groups = new Map<string, PaperLot[]>();
  for (const lot of lots.values()) {
    if (lot.remaining <= 0) continue;
    const { entry } = lot;
    const key =
      entry.kind === 'option'
        ? JSON.stringify([
            entry.engine,
            entry.symbol,
            entry.side,
            entry.strategyName,
          ])
        : entry.id;
    const group = groups.get(key);
    if (group) group.push(lot);
    else groups.set(key, [lot]);
  }
  const positions: PaperPosition[] = Array.from(
    groups.values(),
    (openLots) => ({
      entry: openLots[0].entry,
      lots: openLots,
      ...lotCost(openLots),
    }),
  );
  return {
    positions,
    realized,
    realizedByEntry,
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

export interface PaperStrategySummary {
  id: string;
  groupId: string;
  name: string;
  description: string;
  threadId: string;
  signalSymbol: string;
  symbols: string[];
  startsAt: string;
  endsAt: string | null;
  status: 'scheduled' | 'waiting' | 'active' | 'error' | 'stopped' | 'expired';
  note: string | null;
  lastEventAt: string | null;
}
