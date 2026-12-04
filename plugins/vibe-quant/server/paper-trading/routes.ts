import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import type { DataSource } from 'typeorm';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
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
import { ReadCache } from '../read-cache.js';
import { paperInstruments } from './instruments.js';

const groups = 'plugin_vibe_quant_paper_groups';
const fills = 'plugin_vibe_quant_paper_fills';
const fillColumns = `details || jsonb_build_object('id', id, 'entryId', entry_id, 'quantity', quantity) AS fill`;
const engineSchema = z.enum(['tqsdk', 'tushare', 'tdx']);
const orderSchema = z.strictObject({
  id: z.uuid(),
  symbol: symbolSchema,
  engine: engineSchema,
  side: z.enum(['long', 'short']),
  quantity: z.number().int().positive().max(2147483647),
  entryId: z.uuid().optional(),
});
class TradeError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 = 409,
  ) {
    super(message);
  }
}

export function paperTradingRoutes(
  database: DataSource,
  get: () => {
    config: { engine: Engine };
    state: Pick<StateStore, 'instrument'>;
    store: Pick<MarketStore, 'quotes' | 'orderBooks' | 'rows' | 'table'>;
  },
) {
  const api = new Hono<PluginHttpEnv>();
  type InstrumentPage = Awaited<ReturnType<typeof paperInstruments>>;
  const pages = new WeakMap<object, ReadCache<InstrumentPage>>();
  api.onError((error, c) => {
    if (error instanceof TradeError)
      return c.json({ code: error.message }, error.status);
    throw error;
  });
  api.get('/instruments', async (c) => {
    const parsed = z
      .object({
        product: z
          .string()
          .max(40)
          .regex(/^[A-Z]+\.[A-Z]+$/)
          .optional(),
        q: z.string().trim().max(100).default(''),
        cursor: z
          .string()
          .regex(/^[012]:[A-Za-z0-9_.-]{1,100}$/)
          .optional(),
      })
      .safeParse(c.req.query());
    if (!parsed.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, store } = get();
    const { product, q, cursor } = parsed.data;
    let cache = pages.get(store);
    if (!cache) pages.set(store, (cache = new ReadCache(30_000, 128)));
    return c.json(
      await cache.read(
        JSON.stringify([config.engine, product, q, cursor]),
        () => paperInstruments(store, config.engine, product ?? '', q, cursor),
      ),
    );
  });
  api.get('/groups', async (c) => {
    const owner = c.get('userId');
    return c.json({
      owner,
      groups: await database.query(
        `SELECT id, name FROM ${groups} WHERE user_id=$1 ORDER BY created_at, id`,
        [owner],
      ),
    });
  });
  api.post('/groups', async (c) => {
    const input = z
      .strictObject({ name: z.string().trim().min(1).max(80) })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const [group] = await database.query(
      `INSERT INTO ${groups}(id, user_id, name) VALUES($1,$2,$3)
      ON CONFLICT(user_id, name) DO NOTHING RETURNING id, name`,
      [randomUUID(), c.get('userId'), input.data.name],
    );
    if (!group) throw new TradeError('PAPER_GROUP_NAME_EXISTS');
    return c.json(group, 201);
  });
  api.get('/groups/:id', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const [group] = await database.query(
      `SELECT id FROM ${groups} WHERE id=$1 AND user_id=$2`,
      [id.data, c.get('userId')],
    );
    if (!group) throw new TradeError('PAPER_GROUP_MISSING', 404);
    const rows = await database.query<{ fill: PaperFill }[]>(
      `SELECT ${fillColumns} FROM ${fills} WHERE group_id=$1 ORDER BY sequence`,
      [id.data],
    );
    return c.json(rows.map((row) => row.fill));
  });
  api.post('/marks', async (c) => {
    const input = z
      .strictObject({
        engine: engineSchema,
        symbols: z.array(symbolSchema).min(1).max(64),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, store } = get();
    if (input.data.engine !== config.engine)
      throw new TradeError('PAPER_ENGINE_CHANGED');
    return c.json(
      await paperMarks(store, config.engine, [...new Set(input.data.symbols)]),
    );
  });
  api.post('/groups/:id/orders', async (c) => {
    const group = z.uuid().safeParse(c.req.param('id'));
    const input = orderSchema.safeParse(await c.req.json().catch(() => null));
    if (!group.success || !input.success)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { engine, id, entryId, symbol, side, quantity } = input.data;
    const owner = c.get('userId');
    const { config, state, store } = get();
    const fill = await database.transaction(async (tx) => {
      const [owned] = await tx.query(
        `SELECT id FROM ${groups} WHERE id=$1 AND user_id=$2 FOR UPDATE`,
        [group.data, owner],
      );
      if (!owned) throw new TradeError('PAPER_GROUP_MISSING', 404);
      const [prior] = await tx.query<{ fill: PaperFill }[]>(
        `SELECT ${fillColumns} FROM ${fills} WHERE group_id=$1 AND id=$2`,
        [group.data, id],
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
      if (engine !== config.engine)
        throw new TradeError('PAPER_ENGINE_CHANGED');
      let closing: ReturnType<typeof paperCloseLots>;
      if (entryId) {
        const rows = await tx.query<{ fill: PaperFill }[]>(
          `SELECT ${fillColumns} FROM ${fills} WHERE group_id=$1
           AND details->>'engine'=$2 AND details->>'symbol'=$3 AND details->>'side'=$4
           ORDER BY sequence`,
          [group.data, engine, symbol, side],
        );
        const ledger = paperLedger(rows.map((row) => row.fill));
        const position = ledger.positions.find((p) => p.entry.id === entryId);
        closing = position && paperCloseLots(position, quantity);
        if (!closing) throw new TradeError('PAPER_POSITION_CHANGED');
      }
      const [instrument, marks] = await Promise.all([
        state.instrument(engine, symbol),
        paperMarks(store, engine, [symbol]),
      ]);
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
      const mark = marks.find((row) => row.symbol === symbol);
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
      const details = {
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
        [group.data, id, entryId ?? null, quantity, details],
      );
      return { ...details, id, entryId: entryId ?? null, quantity };
    });
    return c.json(fill);
  });
  return api;
}
