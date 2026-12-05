import { marketEngines, readByEngine } from '../market-engines.js';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import type { DataSource } from 'typeorm';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import { defaultPaperSettings, type PaperFill } from '../../paper-trading.js';
import { symbolSchema } from '../symbols.js';
import { paperMarks } from './marks.js';
import {
  engineSchema,
  groups,
  fills,
  fillColumns,
  orderSchema,
  recordPaperOrder,
  TradeError,
  type PaperMarket,
} from './orders.js';
import { ReadCache } from '../read-cache.js';
import type { PaperStrategyStore } from '../paper-strategies/store.js';
import { paperInstruments } from './instruments.js';

const feeRule = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('fixed'),
    value: z
      .number()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER / 100)
      .multipleOf(0.01),
  }),
  z.strictObject({
    mode: z.literal('percent'),
    value: z.number().min(0).max(100),
  }),
]);
const accountSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  settings: z
    .strictObject({
      initialCapital: z
        .number()
        .positive()
        .max(Number.MAX_SAFE_INTEGER / 100)
        .multipleOf(0.01),
      entryFee: feeRule,
      exitFee: feeRule,
      slippageTicks: z.number().int().nonnegative(),
    })
    .default(defaultPaperSettings),
});

export function paperTradingRoutes(
  database: DataSource,
  get: () => PaperMarket,
  strategies?: PaperStrategyStore,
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
        () =>
          paperInstruments(
            store,
            config.engine,
            product ?? '',
            q,
            cursor,
            config,
          ),
      ),
    );
  });
  api.get('/groups', async (c) => {
    const owner = c.get('userId');
    return c.json({
      owner,
      groups: await database.query(
        `SELECT id, name, settings FROM ${groups} WHERE user_id=$1 ORDER BY created_at, id`,
        [owner],
      ),
    });
  });
  api.post('/groups', async (c) => {
    const input = accountSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const [group] = await database.query(
      `INSERT INTO ${groups}(id, user_id, name, settings) VALUES($1,$2,$3,$4)
      ON CONFLICT(user_id, name) DO NOTHING RETURNING id, name, settings`,
      [randomUUID(), c.get('userId'), input.data.name, input.data.settings],
    );
    if (!group) throw new TradeError('PAPER_GROUP_NAME_EXISTS');
    return c.json(group, 201);
  });
  api.get('/groups/:id/activity', async (c) => {
    const group = z.uuid().safeParse(c.req.param('id'));
    if (!group.success || !strategies)
      return c.json({ code: 'PAPER_GROUP_MISSING' }, 404);
    const owner = c.get('userId');
    const [snapshot, registered] = await Promise.all([
      database.query(
        `SELECT (SELECT id FROM ${fills} WHERE group_id=g.id ORDER BY sequence DESC LIMIT 1) AS latest FROM ${groups} g WHERE g.id=$1 AND g.user_id=$2`,
        [group.data, owner],
      ),
      strategies.list(owner, group.data, true),
    ]);
    if (!snapshot.length) return c.json({ code: 'PAPER_GROUP_MISSING' }, 404);
    return c.json({ latest: snapshot[0].latest, strategies: registered });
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
    if (!marketEngines(config).includes(input.data.engine))
      throw new TradeError('PAPER_ENGINE_CHANGED');
    return c.json(
      await readByEngine(config, input.data.symbols, (source, symbols) =>
        paperMarks(store, source, symbols),
      ),
    );
  });
  api.post('/groups/:id/orders', async (c) => {
    const group = z.uuid().safeParse(c.req.param('id'));
    const input = orderSchema.safeParse(await c.req.json().catch(() => null));
    if (!group.success || !input.success)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const fill = await database.transaction((tx) =>
      recordPaperOrder(tx, get(), c.get('userId'), group.data, input.data),
    );
    return c.json(fill);
  });
  return api;
}
