import {
  marketEngine,
  marketEngines,
  type MarketSources,
} from '../market-engines.js';
import type { DemoBroker } from './demo-broker.js';
import type { DemoPending } from '../../paper-trading.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { EntityManager } from 'typeorm';
import {
  availablePaperCash,
  isPerpetual,
  paperMaxLeverage,
  paperQuantityUnit,
  validPaperSize,
  paperCurrency,
  executionPrice,
  paperCapitalRequired,
  paperCloseLots,
  paperFee,
  paperLedger,
  paperTradable,
  shanghaiDay,
  type PaperFill,
  type PaperPosition,
  type PaperLedgerSummary,
  type PaperAccountSettings,
} from '../../paper-trading.js';
import type { Engine } from '../../shared.js';
import type { StateStore } from '../state-store.js';
import type { MarketStore } from '../clickhouse.js';
import { supports, symbolSchema } from '../symbols.js';
import { paperMarks } from './marks.js';
import { messages } from '../paper-strategies/migration.js';
const fillTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'short',
  timeStyle: 'medium',
  hourCycle: 'h23',
});
export const groups = 'plugin_vibe_quant_paper_groups';
export const fills = 'plugin_vibe_quant_paper_fills';
export const fillColumns = `details || jsonb_build_object('id', id, 'entryId', entry_id, 'quantity', quantity) AS fill`;
export const engineSchema = z.enum(['tqsdk', 'tushare', 'tdx', 'binance']);
export const orderSchema = z.strictObject({
  id: z.uuid(),
  symbol: symbolSchema,
  engine: engineSchema,
  side: z.enum(['long', 'short']),
  quantity: z.number().positive(),
  leverage: z.number().int().min(1).max(paperMaxLeverage).optional(),
  entryId: z.uuid().optional(),
});
export class TradeError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 = 409,
  ) {
    super(message);
  }
}

export type PaperMarket = {
  demo?: DemoBroker;
  config: MarketSources;
  state: Pick<StateStore, 'instrument'>;
  store: Pick<MarketStore, 'quotes' | 'orderBooks' | 'rows' | 'table'>;
};

export async function paperOrderQuote(
  { state, store }: PaperMarket,
  engine: Engine,
  symbol: string,
) {
  const [instrument, marks] = await Promise.all([
    state.instrument(engine, symbol),
    paperMarks(store, engine, [symbol]),
  ]);
  return { instrument, mark: marks.find((row) => row.symbol === symbol) };
}

export async function accountFills(
  db: Pick<EntityManager, 'query'>,
  groupId: string,
) {
  const rows = await db.query<{ fill: PaperFill }[]>(
    `SELECT ${fillColumns} FROM ${fills} WHERE group_id=$1 ORDER BY sequence`,
    [groupId],
  );
  return rows.map((row) => row.fill);
}

type OrderInput =
  | z.infer<typeof orderSchema>
  | { id: string; entryId: string; quantity?: number };
type OrderSource =
  | { id: string; name: string; direction: 'long' | 'short' }
  | { monitor: NonNullable<PaperFill['monitor']> };
type Observation = Awaited<ReturnType<typeof paperOrderQuote>>;

export async function lockPaperAccount(
  tx: EntityManager,
  owner: string,
  groupId: string,
) {
  const [owned] = await tx.query<
    { name: string; settings: PaperAccountSettings }[]
  >(
    `SELECT name,settings FROM ${groups} WHERE id=$1 AND user_id=$2 FOR UPDATE`,
    [groupId, owner],
  );
  if (!owned) throw new TradeError('PAPER_GROUP_MISSING', 404);
  return owned;
}

export async function recordPaperOrder(
  tx: EntityManager,
  market: PaperMarket,
  owner: string,
  groupId: string,
  input: OrderInput,
  source?: OrderSource,
  observation?: Observation,
): Promise<PaperFill | DemoPending> {
  const { id, entryId } = input;
  const contract = 'symbol' in input ? input : undefined;
  const owned = await lockPaperAccount(tx, owner, groupId);
  const cryptoAccount = owned.settings.accountType === 'crypto';
  if (
    cryptoAccount &&
    owned.settings.execution === 'binance-demo' &&
    market.demo
  ) {
    const existing = await market.demo.existing(tx, groupId, id, input);
    if (existing) return existing;
  }
  const [prior] = await tx.query<{ fill: PaperFill }[]>(
    `SELECT ${fillColumns} FROM ${fills} WHERE group_id=$1 AND id=$2`,
    [groupId, id],
  );
  if (prior) {
    const old = prior.fill;
    if (
      (contract &&
        (old.engine !== contract.engine ||
          old.symbol !== contract.symbol ||
          old.side !== contract.side ||
          (contract.leverage !== undefined &&
            old.leverage !== contract.leverage))) ||
      (input.quantity !== undefined && old.quantity !== input.quantity) ||
      (input.quantity === undefined) !== (old.closeAll === true) ||
      old.entryId !== (entryId ?? null)
    )
      throw new TradeError('PAPER_ORDER_CONFLICT');
    return old;
  }
  const ledger = paperLedger(await accountFills(tx, groupId));
  const position = entryId
    ? ledger.positions.find(({ entry }) => entry.id === entryId)
    : undefined;
  return executePaperOrder({
    tx,
    market,
    groupId,
    owned,
    ledger,
    position,
    input,
    source,
    observation,
  });
}

// The caller holds the account lock and resolves the requested lots from its ledger.
export async function executePaperOrder({
  tx,
  market,
  groupId,
  owned,
  ledger,
  position,
  input,
  reason,
  source,
  observation,
}: {
  tx: EntityManager;
  market: PaperMarket;
  groupId: string;
  owned: Awaited<ReturnType<typeof lockPaperAccount>>;
  ledger: PaperLedgerSummary;
  position?: PaperPosition;
  input: OrderInput;
  reason?: string;
  source?: OrderSource;
  observation?: Observation;
}): Promise<PaperFill | DemoPending> {
  const { id, entryId } = input;
  const monitor = source && 'monitor' in source ? source.monitor : undefined;
  const strategy = source && 'id' in source ? source : undefined;
  const contract = 'symbol' in input ? input : undefined;
  const { settings } = owned;
  const cryptoAccount = settings.accountType === 'crypto';
  const target = contract ?? position?.entry;
  let quantity = input.quantity ?? position?.remaining;
  if (
    cryptoAccount &&
    settings.execution === 'binance-demo' &&
    position &&
    input.quantity === undefined &&
    market.demo
  ) {
    const step = (await market.demo.instrument(position.entry.symbol))
      ?.cryptoRules?.step;
    if (!step) throw new TradeError('PAPER_UNTRADEABLE');
    quantity = Number(
      (
        Math.floor(Number((position.remaining / step).toPrecision(15))) * step
      ).toPrecision(15),
    );
  }
  if (!target || quantity === undefined)
    throw new TradeError('PAPER_POSITION_CHANGED');
  const { engine, symbol, side } = target;
  const crypto = engine === 'binance';
  const perpetual = isPerpetual(symbol);
  if (crypto !== (settings.accountType === 'crypto'))
    throw new TradeError('PAPER_ACCOUNT_TYPE_MISMATCH');
  if (contract?.leverage !== undefined && (!perpetual || entryId))
    throw new TradeError('PAPER_INVALID_ORDER');
  const leverage = perpetual
    ? (position?.entry.leverage ?? contract?.leverage ?? settings.leverage ?? 1)
    : 1;
  if (
    !marketEngines(market.config).includes(engine) ||
    engine !== marketEngine(market.config, symbol)
  )
    throw new TradeError('PAPER_ENGINE_CHANGED');
  const closing = position && paperCloseLots(position, quantity);
  if (
    entryId &&
    (!closing ||
      !position ||
      position.entry.engine !== engine ||
      position.entry.symbol !== symbol ||
      position.entry.side !== side ||
      (strategy && position.entry.strategyName !== strategy.name) ||
      (monitor &&
        (position.entry.monitor?.id !== monitor.id ||
          position.entry.monitor.lot !== monitor.lot)))
  )
    throw new TradeError('PAPER_POSITION_CHANGED');
  if (crypto) {
    if (!market.demo || settings.execution !== 'binance-demo')
      throw new TradeError('DEMO_ACCOUNT_REQUIRED');
    if (
      !/^BINANCE\.[A-Z0-9]+USDT(?:-PERP)?$/.test(symbol) ||
      (side === 'short' && !perpetual) ||
      !(quantity > 0) ||
      !Number.isFinite(quantity)
    )
      throw new TradeError('PAPER_INVALID_ORDER');
    if (entryId && !position?.entry.exchangeOrderId)
      throw new TradeError('DEMO_LEGACY_POSITION');
    const origin = position?.entry;
    return market.demo.enqueue(
      tx,
      groupId,
      id,
      input,
      {
        symbol,
        name: origin?.name ?? symbol,
        side,
        quantity,
        entryId: entryId ?? null,
        entryPrice: origin?.entryPrice,
        ...(reason && { reason }),
        ...(perpetual && { leverage }),
        ...(input.quantity === undefined && { closeAll: true }),
        monitor: monitor ?? origin?.monitor,
        strategyId: strategy?.id ?? origin?.strategyId,
        strategyName: strategy?.name ?? origin?.strategyName,
        signalDirection: strategy?.direction ?? origin?.signalDirection,
      },
      position?.remaining,
    );
  }
  const { instrument, mark } =
    observation ?? (await paperOrderQuote(market, engine, symbol));
  if (
    !instrument ||
    !supports(engine, instrument) ||
    !paperTradable(instrument)
  )
    throw new TradeError('PAPER_UNTRADEABLE');
  const stock = instrument.kind === 'stock';
  if (
    (side === 'short' && instrument.kind !== 'future') ||
    !validPaperSize(instrument, quantity)
  )
    throw new TradeError('PAPER_INVALID_ORDER');
  const now = Date.now() / 1000;
  if (
    stock &&
    closing &&
    shanghaiDay(now) <= shanghaiDay(closing.lots[0].entry.time)
  )
    throw new TradeError('PAPER_STOCK_T1');
  const price = executionPrice(
    mark,
    side,
    !!entryId,
    now,
    settings.slippageTicks,
    instrument.priceTick,
  );
  if (
    !mark ||
    price === null ||
    closing?.lots.some(({ entry }) => mark.executionTime < entry.quoteTime)
  )
    throw new TradeError('PAPER_QUOTE_UNAVAILABLE');
  const multiplier =
    closing?.cost.multiplier ?? (stock ? 1 : instrument.volumeMultiple);
  if (!multiplier || !Number.isFinite(multiplier) || multiplier <= 0)
    throw new TradeError('PAPER_MULTIPLIER_MISSING');
  const notional = price * quantity * multiplier;
  const fee = paperFee(
    entryId ? settings.exitFee : settings.entryFee,
    notional,
  );
  if (!Number.isFinite(notional) || !Number.isFinite(fee))
    throw new TradeError('PAPER_INVALID_ORDER');
  if (
    !entryId &&
    paperCapitalRequired(instrument.kind, notional, fee) >
      availablePaperCash(settings.initialCapital, ledger)
  )
    throw new TradeError('PAPER_INSUFFICIENT_FUNDS');
  const opened = closing?.lots[0].entry;
  const originMonitor = monitor ?? opened?.monitor;
  const details = {
    ...(reason && { reason }),
    ...(originMonitor && { monitor: originMonitor }),
    ...(input.quantity === undefined && { closeAll: true }),
    ...(opened?.strategyName && {
      strategyName: opened.strategyName,
      strategyId: opened.strategyId,
      signalDirection: opened.signalDirection,
    }),
    ...(strategy
      ? {
          strategyId: strategy.id,
          strategyName: strategy.name,
          signalDirection: strategy.direction,
        }
      : {}),
    symbol,
    engine,
    kind: instrument.kind,
    ...(instrument.kind === 'option' &&
      instrument.underlying && {
        underlying: instrument.underlying,
      }),
    name: instrument.name,
    side,
    price,
    fee,
    multiplier,
    entryPrice: closing?.cost.entryPrice ?? price,
    ...(closing &&
      closing.lots.length > 1 && {
        allocations: closing.lots.map(({ entry, remaining }) => ({
          entryId: entry.id,
          quantity: remaining,
        })),
      }),
    time: now,
    quoteTime: mark.executionTime,
  };
  const [record] = await tx.query<{ sequence: string }[]>(
    `INSERT INTO ${fills}(group_id,id,entry_id,quantity,details) VALUES($1,$2,$3,$4,$5) RETURNING sequence`,
    [groupId, id, entryId ?? null, quantity, details],
  );
  const fill = { ...details, id, entryId: entryId ?? null, quantity };
  if (fill.strategyId) {
    const prompt = [
      `模拟${entryId ? '离场' : '入场'}已成交（${strategy ? '策略委托' : '手动委托'}）`,
      `账户 ${owned.name}（${groupId}）`,
      `合约 ${symbol} · 信号${fill.signalDirection === 'short' ? '看跌' : '看涨'} · ${quantity} ${paperQuantityUnit(instrument.kind, symbol)} · 成交价 ${price} · 手续费 ${fee} ${paperCurrency(settings)}`,
      `北京时间 ${fillTime.format(now * 1000)} · 成交编号 ${id}`,
    ].join('\n');
    await tx.query(
      `INSERT INTO ${messages}(id,strategy_id,prompt,fill_sequence) VALUES($1,$2,$3,$4)`,
      [randomUUID(), fill.strategyId, prompt, record.sequence],
    );
  }
  return fill;
}
