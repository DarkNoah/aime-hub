import { isIndexSymbol } from './signal-types.js';
import {
  isPerpetual,
  type Engine,
  type Instrument,
  type InstrumentKind,
} from './shared.js';
export { isPerpetual } from './shared.js';

export type PaperKind = Exclude<InstrumentKind, 'continuous'>;
export function paperFutureProduct(symbol: string) {
  const match =
    /^(?:(?:KQ\.[im]|NEAR)@([A-Z]+\.[A-Za-z]+)|([A-Z]+\.[A-Za-z]+)\d{3,4})$/.exec(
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
    (item.kind !== 'crypto' || !!item.cryptoRules) &&
    !isIndexSymbol(item.symbol) &&
    (!item.assetClass || item.assetClass === 'stock')
  );
}
export type PaperSide = 'long' | 'short';
export interface PaperFeeRule {
  mode: 'fixed' | 'percent';
  value: number;
}
export type PaperAccountType = 'domestic' | 'crypto';
export const paperMaxLeverage = 20;
export const paperReasonLimit = 500;
export interface PaperAccountSettings {
  /** Absent on existing domestic accounts. */
  accountType?: PaperAccountType;
  execution?: 'binance-demo';
  leverage?: number;
  perpetualFeePct?: number;
  initialCapital: number;
  entryFee: PaperFeeRule;
  exitFee: PaperFeeRule;
  slippageTicks: number;
}
export const defaultPaperSettings = {
  initialCapital: 1_000_000,
  entryFee: { mode: 'fixed', value: 0 },
  exitFee: { mode: 'fixed', value: 0 },
  slippageTicks: 0,
} satisfies PaperAccountSettings;
export const defaultCryptoSettings = {
  accountType: 'crypto',
  initialCapital: 10000,
  entryFee: { mode: 'percent', value: 0.1 },
  exitFee: { mode: 'percent', value: 0.1 },
  perpetualFeePct: 0.05,
  leverage: 1,
  slippageTicks: 0,
} satisfies PaperAccountSettings;
export const paperCurrency = (settings: PaperAccountSettings) =>
  settings.accountType === 'crypto' ? 'USDT' : '元';
export function paperQuantityUnit(kind: PaperKind, symbol: string) {
  if (kind === 'crypto')
    return symbol.slice('BINANCE.'.length).replace(/USDT(?:-PERP)?$/, '');
  return kind === 'stock' ? '股' : '手';
}
export function paperExecutionFee(
  settings: PaperAccountSettings,
  symbol: string,
  closing: boolean,
): PaperFeeRule {
  if (isPerpetual(symbol))
    return {
      mode: 'percent',
      value: settings.perpetualFeePct ?? defaultCryptoSettings.perpetualFeePct,
    };
  return closing ? settings.exitFee : settings.entryFee;
}
export function validPaperSize(
  item: Pick<Instrument, 'kind' | 'symbol' | 'cryptoRules'>,
  quantity: number,
) {
  if (!(quantity > 0) || !Number.isFinite(quantity)) return false;
  if (item.kind !== 'crypto')
    return (
      Number.isSafeInteger(quantity) &&
      quantity <= 2147483647 &&
      (item.kind !== 'stock' || quantity % 100 === 0)
    );
  const rules = item.cryptoRules;
  if (
    !rules ||
    !(rules.step > 0) ||
    quantity < rules.min ||
    quantity > rules.max
  )
    return false;
  const origin = isPerpetual(item.symbol) ? rules.min : 0;
  const steps = Math.round((quantity - origin) / rules.step);
  return (
    Number.isSafeInteger(steps) &&
    Number((origin + steps * rules.step).toPrecision(15)) === quantity
  );
}
export function withinPaperNotionalLimits(
  item: Instrument,
  notional: number,
  closing: boolean,
) {
  const rules = item.cryptoRules;
  if (!rules) return true;
  const value = Number(notional.toPrecision(15));
  return (
    ((closing && isPerpetual(item.symbol)) || value >= rules.minNotional) &&
    (rules.maxNotional === undefined || value <= rules.maxNotional)
  );
}
export interface PaperAccount {
  id: string;
  name: string;
  settings: PaperAccountSettings;
}
export function matchesPaperAccount(account: PaperAccount, crypto: boolean) {
  return crypto
    ? account.settings.accountType === 'crypto' &&
        account.settings.execution === 'binance-demo'
    : account.settings.accountType !== 'crypto';
}
export interface DemoCredentials {
  apiKey: string;
  apiSecret: string;
}
export interface DemoWallet {
  spot: { asset: string; free: string; locked: string }[] | null;
  futures: {
    available: string;
    wallet: string;
    unrealized: string;
    positions: {
      symbol: string;
      positionSide: string;
      positionAmt: string;
      entryPrice: string;
      markPrice: string;
      unRealizedProfit: string;
    }[];
  } | null;
}
export interface DemoPending {
  pending: true;
  id: string;
  groupId: string;
}
export interface PaperFill {
  /** Sender's explanation for this specific opening or closing fill. */
  reason?: string;
  /** Chart monitors are independent of chat-registered paper strategies. */
  monitor?: { id: string; name: string; lot: string };
  exchangeOrderId?: string;
  commissions?: { asset: string; amount: number }[];
  baseCommission?: number;
  strategyId?: string;
  strategyName?: string;
  signalDirection?: PaperSide;
  id: string;
  entryId: string | null;
  /** The order requested the entire remaining position under the account lock. */
  closeAll?: boolean;
  /** Opening leverage, fixed for this perpetual lot across partial closes. */
  leverage?: number;
  /** FIFO matches when one sale consumes multiple opening fills. */
  allocations?: { entryId: string; quantity: number }[];
  engine: Engine;
  symbol: string;
  /** Option underlying supplied by the exchange catalog. */
  underlying?: string;
  name: string;
  kind: PaperKind;
  side: PaperSide;
  quantity: number;
  multiplier: number;
  price: number;
  /** Amount charged in the account currency. Historical fills have no fee. */
  fee?: number;
  entryPrice: number;
  time: number;
  quoteTime: number;
}
export interface PaperMark {
  symbol: string;
  price: number;
  perpetualOpening?: PerpetualOpening;
  time: number;
  buy: number | null;
  sell: number | null;
  executionTime: number;
  validUntil: number;
}
export interface PerpetualOpening {
  markPrice: number;
  minQuantity: number;
  validUntil: number;
}
export function minimumOpenQuantityMessage(quantity: number, symbol: string) {
  return `永续开仓至少需要 ${quantity} ${paperQuantityUnit('crypto', symbol)}`;
}
export const demoMinimumOpenCode = 'DEMO_MIN_OPEN_QUANTITY:';
export function demoMinimumError(code: string | null, symbol: string) {
  if (!code?.startsWith(demoMinimumOpenCode)) return;
  const quantity = Number(code.slice(demoMinimumOpenCode.length));
  if (Number.isFinite(quantity) && quantity > 0)
    return minimumOpenQuantityMessage(quantity, symbol);
}
interface PaperLot {
  entry: PaperFill;
  remaining: number;
}
type PaperCost = Pick<
  PaperFill,
  'entryPrice' | 'side' | 'multiplier' | 'leverage'
>;
export interface PaperPosition extends PaperLot {
  lots: PaperLot[];
  cost: PaperCost;
}
export interface PaperLedgerSummary {
  crypto: boolean;
  positions: PaperPosition[];
  realized: number;
  fees: number;
  openCapital: number;
}
export interface PaperCloseResult {
  entryId: string;
  status: 'closed' | 'partial' | 'pending' | 'failed';
  code?: string;
}
export interface PaperTradeRecord {
  fill: PaperFill;
  exits: Pick<
    PaperFill,
    'id' | 'time' | 'quantity' | 'price' | 'fee' | 'commissions' | 'reason'
  >[];
  realizedPnl: number | null;
}
export interface PaperRecordsPage {
  page: number;
  pages: number;
  total: number;
  confirmedOrderId: string | null;
  records: PaperTradeRecord[];
  ledger: PaperLedgerSummary;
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
const cryptoPrecision = (value: number) => Number(value.toFixed(8));
export function paperFee(rule: PaperFeeRule, notional: number, crypto = false) {
  return (crypto ? cryptoPrecision : cents)(
    rule.mode === 'fixed' ? rule.value : notional * (rule.value / 100),
  );
}
export const paperFutureMarginRate = 0.12;
export function paperCapitalRequired(
  kind: PaperKind,
  notional: number,
  fee: number,
  leverage = 1,
) {
  if (kind === 'crypto') return cryptoPrecision(notional / leverage + fee);
  return cents(
    cents(notional * (kind === 'future' ? paperFutureMarginRate : 1)) + fee,
  );
}
export function entryFeeShare(entry: PaperFill, quantity: number) {
  const acquired = entry.quantity - (entry.baseCommission ?? 0);
  return acquired > 0 ? (entry.fee ?? 0) * (quantity / acquired) : 0;
}
export function availablePaperCash(
  initialCapital: number,
  ledger: PaperLedgerSummary,
) {
  return (ledger.crypto ? cryptoPrecision : cents)(
    initialCapital + ledger.realized - ledger.openCapital,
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
        ...(entry.leverage && { leverage: entry.leverage }),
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

export function paperPosition(lots: PaperLot[]): PaperPosition {
  return { entry: lots[0].entry, lots, ...lotCost(lots) };
}

export function paperCloseLots(position: PaperPosition, quantity: number) {
  if (
    !Number.isFinite(quantity) ||
    (position.entry.kind !== 'crypto' && !Number.isSafeInteger(quantity)) ||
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

export function paperExitAllocations(fill: PaperFill) {
  if (fill.entryId === null) return [];
  return (
    fill.allocations ?? [{ entryId: fill.entryId, quantity: fill.quantity }]
  );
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
      lots.set(fill.id, {
        entry: fill,
        remaining: fill.baseCommission
          ? cryptoPrecision(fill.quantity - fill.baseCommission)
          : fill.quantity,
      });
      basis += fill.price * fill.quantity * fill.multiplier;
    } else {
      let closePnl = 0;
      for (const match of paperExitAllocations(fill)) {
        const lot = lots.get(match.entryId)!;
        lot.remaining =
          fill.kind === 'crypto'
            ? cryptoPrecision(lot.remaining - match.quantity)
            : lot.remaining - match.quantity;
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
        entry.leverage,
      ) + entryFeeShare(entry, lot.remaining);
    const key =
      entry.kind === 'option' && !entry.monitor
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
  const positions = Array.from(groups.values(), paperPosition);
  return {
    crypto: fills.some((f) => f.kind === 'crypto'),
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
  const cost =
    (fill.entryPrice * quantity * fill.multiplier) / (fill.leverage ?? 1);
  return pnl !== null && cost > 0 ? pnl / cost : null;
}

export function valuePaperPositions(
  ledger: PaperLedgerSummary,
  markFor: (entry: PaperFill) => Pick<PaperMark, 'price' | 'time'> | undefined,
) {
  const { positions, realized } = ledger;
  const liveLots = new Map<
    string,
    {
      position: PaperPosition;
      remaining: number;
      mark: Pick<PaperMark, 'price' | 'time'> | undefined;
      pnl: number | null;
      returnRate: number | null;
    }
  >();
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
      liveLots.set(lot.entry.id, {
        position,
        remaining: lot.remaining,
        mark: current ? mark : undefined,
        pnl: lotPnl,
        returnRate: paperReturn(lot.entry, lot.remaining, lotPnl),
      });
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
  return { valued, liveLots, floating, total };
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
