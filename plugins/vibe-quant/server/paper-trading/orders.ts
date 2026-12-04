import { z } from 'zod';
import type { EntityManager } from 'typeorm';
import {
  executionPrice,
  paperCloseLots,
  paperLedger,
  paperTradable,
  shanghaiDay,
  type PaperFill,
} from '../../paper-trading.js';
import type { Engine } from '../../shared.js';
import type { StateStore } from '../state-store.js';
import type { MarketStore } from '../clickhouse.js';
import { supports, symbolSchema } from '../symbols.js';
import { paperMarks } from './marks.js';
export const groups = 'plugin_vibe_quant_paper_groups';
export const fills = 'plugin_vibe_quant_paper_fills';
export const fillColumns = `details || jsonb_build_object('id', id, 'entryId', entry_id, 'quantity', quantity) AS fill`;
export const engineSchema = z.enum(['tqsdk', 'tushare', 'tdx']);
export const orderSchema = z.strictObject({
  id: z.uuid(),
  symbol: symbolSchema,
  engine: engineSchema,
  side: z.enum(['long', 'short']),
  quantity: z.number().int().positive().max(2147483647),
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
  config: { engine: Engine };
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

export async function recordPaperOrder(
  tx: EntityManager,
  market: PaperMarket,
  owner: string,
  groupId: string,
  input: z.infer<typeof orderSchema>,
  strategy?: { id: string; name: string; direction: 'long' | 'short' },
  observation?: Awaited<ReturnType<typeof paperOrderQuote>>,
): Promise<PaperFill> {
  const { engine, id, entryId, symbol, side, quantity } = input;
  const [owned] = await tx.query(
    `SELECT id FROM ${groups} WHERE id=$1 AND user_id=$2 FOR UPDATE`,
    [groupId, owner],
  );
  if (!owned) throw new TradeError('PAPER_GROUP_MISSING', 404);
  const [prior] = await tx.query<{ fill: PaperFill }[]>(
    `SELECT ${fillColumns} FROM ${fills} WHERE group_id=$1 AND id=$2`,
    [groupId, id],
  );
  if (prior) {
    const old = prior.fill;
    if (
      old.engine !== engine ||
      old.symbol !== symbol ||
      old.side !== side ||
      old.quantity !== quantity ||
      old.entryId !== (entryId ?? null)
    )
      throw new TradeError('PAPER_ORDER_CONFLICT');
    return old;
  }
  if (engine !== market.config.engine)
    throw new TradeError('PAPER_ENGINE_CHANGED');
  let closing: ReturnType<typeof paperCloseLots>;
  if (entryId) {
    const rows = await tx.query<{ fill: PaperFill }[]>(
      `SELECT ${fillColumns} FROM ${fills} WHERE group_id=$1
           AND details->>'engine'=$2 AND details->>'symbol'=$3 AND details->>'side'=$4
           ORDER BY sequence`,
      [groupId, engine, symbol, side],
    );
    const ledger = paperLedger(rows.map((row) => row.fill));
    const position = ledger.positions.find((p) => p.entry.id === entryId);
    closing = position && paperCloseLots(position, quantity);
    if (
      !closing ||
      (strategy && position?.entry.strategyName !== strategy.name)
    )
      throw new TradeError('PAPER_POSITION_CHANGED');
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
    (stock && quantity % 100 !== 0)
  )
    throw new TradeError('PAPER_INVALID_ORDER');
  const now = Date.now() / 1000;
  if (
    stock &&
    closing &&
    shanghaiDay(now) <= shanghaiDay(closing.lots[0].entry.time)
  )
    throw new TradeError('PAPER_STOCK_T1');
  const price = executionPrice(mark, side, !!entryId, now);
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
  const opened = closing?.lots[0].entry;
  const details = {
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
    name: instrument.name,
    side,
    price,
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
  await tx.query(
    `INSERT INTO ${fills}(group_id,id,entry_id,quantity,details) VALUES($1,$2,$3,$4,$5)`,
    [groupId, id, entryId ?? null, quantity, details],
  );
  return { ...details, id, entryId: entryId ?? null, quantity };
}
