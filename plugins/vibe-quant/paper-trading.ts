import { isIndexSymbol } from './signal-types.js';
import type { Engine, Instrument, InstrumentKind } from './shared.js';

export type PaperKind = Exclude<InstrumentKind, 'continuous' | 'crypto'>;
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
    item.kind !== 'crypto' &&
    !isIndexSymbol(item.symbol) &&
    (!item.assetClass || item.assetClass === 'stock')
  );
}
export type PaperSide = 'long' | 'short';
export interface PaperFeeRule {
  mode: 'fixed' | 'percent';
  value: number;
}
export interface PaperAccountSettings {
  initialCapital: number;
  entryFee: PaperFeeRule;
  exitFee: PaperFeeRule;
  slippageTicks: number;
}
export const defaultPaperSettings: PaperAccountSettings = {
  initialCapital: 1_000_000,
  entryFee: { mode: 'fixed', value: 0 },
  exitFee: { mode: 'fixed', value: 0 },
  slippageTicks: 0,
};
export interface PaperAccount {
  id: string;
  name: string;
  settings: PaperAccountSettings;
}
export interface PaperFill {
  strategyId?: string;
  strategyName?: string;
  signalDirection?: PaperSide;
  id: string;
  entryId: string | null;
  /** The order requested the entire remaining position under the account lock. */
  closeAll?: boolean;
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
  /** Amount charged for this fill in yuan. Historical fills have no fee. */
  fee?: number;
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

const yuanPrecision = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  maximumFractionDigits: 2,
});
const cents = (yuan: number) => Number(yuanPrecision.format(yuan));
export function paperFee(rule: PaperFeeRule, notional: number) {
  return cents(
    rule.mode === 'fixed' ? rule.value : notional * (rule.value / 100),
  );
}
export const paperFutureMarginRate = 0.12;
export function paperCapitalRequired(
  kind: PaperKind,
  notional: number,
  fee: number,
) {
  return cents(
    cents(notional * (kind === 'future' ? paperFutureMarginRate : 1)) + fee,
  );
}
export function entryFeeShare(entry: PaperFill, quantity: number) {
  return (entry.fee ?? 0) * (quantity / entry.quantity);
}
export function availablePaperCash(
  initialCapital: number,
  ledger: ReturnType<typeof paperLedger>,
) {
  return cents(initialCapital + ledger.realized - ledger.openCapital);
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
  const realizedByClose = new Map<string, number>();
  let realized = 0;
  let fees = 0;
  let basis = 0;
  for (const fill of fills) {
    const fee = fill.fee ?? 0;
    fees += fee;
    if (fill.entryId === null) {
      lots.set(fill.id, { entry: fill, remaining: fill.quantity });
      basis += fill.price * fill.quantity * fill.multiplier;
    } else {
      let closePnl = 0;
      for (const match of fill.allocations ?? [
        { entryId: fill.entryId, quantity: fill.quantity },
      ]) {
        const lot = lots.get(match.entryId)!;
        lot.remaining -= match.quantity;
        const pnl =
          paperPnl(lot.entry, match.quantity, fill.price) -
          entryFeeShare(lot.entry, match.quantity) -
          fee * (match.quantity / fill.quantity);
        realizedByEntry.set(
          match.entryId,
          (realizedByEntry.get(match.entryId) ?? 0) + pnl,
        );
        closePnl += pnl;
      }
      realizedByClose.set(fill.id, closePnl);
      realized += closePnl;
    }
  }
  const groups = new Map<string, PaperLot[]>();
  let openCapital = 0;
  for (const lot of lots.values()) {
    if (lot.remaining <= 0) continue;
    const { entry } = lot;
    openCapital +=
      paperCapitalRequired(
        entry.kind,
        entry.price * lot.remaining * entry.multiplier,
        0,
      ) + entryFeeShare(entry, lot.remaining);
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
    realizedByClose,
    fees,
    openCapital,
    basis,
  };
}
export function paperReturn(
  fill: PaperPosition['cost'],
  quantity: number,
  pnl: number | null,
) {
  const cost = fill.entryPrice * quantity * fill.multiplier;
  return pnl !== null && cost > 0 ? pnl / cost : null;
}

export function valuePaperPositions(
  ledger: ReturnType<typeof paperLedger>,
  markFor: (entry: PaperFill) => Pick<PaperMark, 'price' | 'time'> | undefined,
) {
  const { positions, realized } = ledger;
  const liveRates = new Map<string, number | null>();
  const valued = positions.map((position) => {
    const { entry } = position;
    const mark = markFor(entry);
    let pnl: number | null = 0;
    for (const lot of position.lots) {
      const current =
        mark &&
        (entry.engine === 'tdx'
          ? shanghaiDay(mark.time) >= shanghaiDay(lot.entry.quoteTime)
          : mark.time >= lot.entry.quoteTime);
      const lotPnl = current
        ? paperPnl(lot.entry, lot.remaining, mark.price) -
          entryFeeShare(lot.entry, lot.remaining)
        : null;
      liveRates.set(
        lot.entry.id,
        paperReturn(lot.entry, lot.remaining, lotPnl),
      );
      pnl = pnl === null || lotPnl === null ? null : pnl + lotPnl;
    }
    const returnRate = paperReturn(position.cost, position.remaining, pnl);
    return {
      position,
      entry,
      mark: pnl === null ? undefined : mark,
      pnl,
      returnRate,
    };
  });
  const floating = valued.every((row) => row.pnl !== null)
    ? valued.reduce((sum, row) => sum + row.pnl!, 0)
    : null;
  const total = floating === null ? null : realized + floating;
  return { valued, liveRates, floating, total };
}

export function shanghaiDay(seconds: number) {
  return Math.floor((seconds + 8 * 3600) / 86400);
}
export function executionPrice(
  mark: PaperMark | undefined,
  side: PaperSide,
  closing: boolean,
  now: number,
  slippageTicks = 0,
  priceTick?: number,
) {
  if (!mark || now >= mark.validUntil) return null;
  const buy = (side === 'long') !== closing;
  const quote = buy ? mark.buy : mark.sell;
  if (quote === null || slippageTicks === 0) return quote;
  if (!priceTick || priceTick <= 0 || !Number.isFinite(priceTick)) return null;
  const price = quote + (buy ? 1 : -1) * slippageTicks * priceTick;
  return price > 0 && Number.isFinite(price)
    ? Number(price.toPrecision(15))
    : null;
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
