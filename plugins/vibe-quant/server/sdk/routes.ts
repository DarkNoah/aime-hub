import { derivedPeriod } from '../bar-periods.js';
import {
  futuresEngine,
  groupByEngine,
  marketEngines,
  readByEngine,
} from '../market-engines.js';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import {
  continuousFamily,
  isNearIndex,
  NEAR_PREFIX,
  DURATIONS,
  type Bar,
  type SyncStatus,
} from '../../shared.js';
import type { QuantConfig } from '../config.js';
import type { MarketStore } from '../clickhouse.js';
import type { StateStore } from '../state-store.js';
import {
  hasOptionProduct,
  optionChain,
  optionVolumePrefix,
} from '../strategies/option-chain.js';
import { monitorNearMappings } from '../strategies/near-index.js';
import { historicalInstrument, supports } from '../symbols.js';
import type { StrategyFeed } from './feed.js';
import type { StrategySubscriptions } from './subscriptions.js';

type Dependencies = {
  config: QuantConfig;
  store: MarketStore;
  state: StateStore;
  feed: StrategyFeed;
  optionMinuteFeed?: StrategyFeed;
  subscriptions: StrategySubscriptions;
  status: () => SyncStatus;
};
const symbolSchema = z.string().regex(/^[A-Za-z0-9_.@-]{1,100}$/);

const chainSymbols = z
  .string()
  .transform((value) => value.split(','))
  .pipe(z.array(symbolSchema).min(1).max(48));

export function strategyDataRoutes(get: (symbol?: string) => Dependencies) {
  const api = new Hono<PluginHttpEnv>();
  const sessions = new Map<
    string,
    { owner: string; symbols: Set<string>; near?: string; expires: number }
  >();
  const pending = new Map<string, number>();
  async function retain(owner: string, id: string, symbols: string[]) {
    const groups = [...groupByEngine(get().config, symbols).values()];
    try {
      for (const group of groups) {
        if (!(await get(group[0]).subscriptions.retain(owner, id, group))) {
          await Promise.all(
            groups.map((g) => get(g[0]).subscriptions.release(owner, id)),
          );
          return false;
        }
      }
      return true;
    } catch (error) {
      await Promise.allSettled(
        groups.map((g) => get(g[0]).subscriptions.release(owner, id)),
      );
      throw error;
    }
  }
  const prune = () => {
    for (const [id, session] of sessions)
      if (session.expires < Date.now()) sessions.delete(id);
  };
  api.get('/instruments/:symbol', async (c) => {
    const parsed = symbolSchema.safeParse(c.req.param('symbol'));
    if (!parsed.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { state, config } = get(parsed.data);
    const item = await state.instrument(config.engine, parsed.data);
    return item ? c.json(item) : c.json({ code: 'INSTRUMENT_NOT_FOUND' }, 404);
  });
  api.get('/option-availability', async (c) => {
    const symbol = symbolSchema.safeParse(c.req.query('symbol'));
    if (!symbol.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { store, config } = get(symbol.data);
    return c.json({
      available: await hasOptionProduct(store, config.engine, symbol.data),
    });
  });
  api.get('/option-chain', async (c) => {
    const query = z
      .object({
        symbol: symbolSchema,
        start: z.coerce.number().int().positive(),
        end: z.coerce.number().int().positive(),
      })
      .safeParse(c.req.query());
    if (!query.success || query.data.end <= query.data.start)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, store } = get(query.data.symbol);
    return c.json(
      await optionChain(
        store,
        config.engine,
        [query.data.symbol],
        query.data.start,
        query.data.end,
      ),
    );
  });
  api.get('/option-volume-prefix', async (c) => {
    const query = z
      .object({
        symbols: chainSymbols,
        start: z.coerce.number().int().positive(),
      })
      .safeParse(c.req.query());
    if (!query.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { store, config } = get(query.data.symbols[0]);
    return c.json(
      await optionVolumePrefix(
        store,
        config.engine,
        query.data.symbols,
        query.data.start,
      ),
    );
  });
  // Page by both time and symbol so a minute can span multiple pages.
  api.get('/option-minutes', async (c) => {
    const parsed = z
      .object({
        symbols: chainSymbols,
        start: z.coerce.number().int().nonnegative(),
        end: z.coerce.number().int().positive(),
        after_time: z.coerce.number().int().nonnegative().optional(),
        after_symbol: symbolSchema.optional(),
      })
      .safeParse(c.req.query());
    if (!parsed.success || parsed.data.start >= parsed.data.end)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { symbols, start, end, after_time, after_symbol } = parsed.data;
    // A retry can contain only the cash index. Keep it on the same engine
    // as the rest of the option chain even with a separate equity provider.
    const { store, config, optionMinuteFeed } = get(symbols[0]);
    const engine = futuresEngine(config);
    let bars = await store.rows<Bar>(
      `SELECT symbol, duration, toFloat64(time) AS time, open, high, low, close, volume
       FROM ${store.table('bars')} FINAL WHERE engine={engine:String} AND duration=60
       AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)')))
       AND time >= {start:UInt64} AND time < {end:UInt64}
       AND (time, symbol) > ({afterTime:Int64}, {afterSymbol:String})
       ORDER BY time, symbol LIMIT 512`,
      {
        engine,
        symbols: JSON.stringify(symbols),
        start: String(start),
        end: String(end),
        afterTime: String(after_time ?? start - 1),
        afterSymbol: after_symbol ?? '',
      },
    );
    // The collector publishes before ClickHouse flushes. Reconcile only the
    // live tail, with the same cursor, sort and page limit as the archive.
    const tail = Math.max(start, Math.floor(Date.now() / 60000) * 60 - 180);
    if (
      engine === 'tqsdk' &&
      optionMinuteFeed &&
      end > tail &&
      (bars.length < 512 || bars[511].time >= tail)
    ) {
      const merged = new Map(
        bars.map((row) => [`${row.time}:${row.symbol}`, row]),
      );
      for (const row of optionMinuteFeed.closedMinutes(
        new Set(symbols),
        tail,
        end,
      )) {
        if (
          after_time !== undefined &&
          (row.time < after_time ||
            (row.time === after_time && row.symbol <= (after_symbol ?? '')))
        )
          continue;
        merged.set(`${row.time}:${row.symbol}`, row);
      }
      bars = [...merged.values()]
        .sort(
          (a, b) =>
            a.time - b.time ||
            (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0),
        )
        .slice(0, 512);
    }
    const last = bars.at(-1);
    return c.json({
      bars,
      next:
        bars.length === 512 && last
          ? { after_time: last.time, after_symbol: last.symbol }
          : null,
    });
  });
  api.get('/perpetual-minutes', async (c) => {
    const parsed = z
      .object({
        symbol: z.string().regex(/^BINANCE\.[A-Z0-9]+USDT-PERP$/),
        start: z.coerce.number().int().nonnegative().multipleOf(60),
        end: z.coerce.number().int().positive().multipleOf(60),
      })
      .safeParse(c.req.query());
    if (
      !parsed.success ||
      parsed.data.end <= parsed.data.start ||
      parsed.data.end - parsed.data.start > 480 * 60
    )
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { symbol, start, end } = parsed.data;
    const { store, config } = get(symbol);
    if (
      !marketEngines(get().config).includes('binance') ||
      config.engine !== 'binance'
    )
      return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    return c.json(
      await store.perpetualMinutes.read(symbol, start, end, c.req.raw.signal),
    );
  });
  api.get('/history', async (c) => {
    const parsed = z
      .object({
        symbol: symbolSchema,
        duration: z.coerce
          .number()
          .refine((value) => DURATIONS.some((d) => d === value)),
        after: z.coerce.number().finite().nonnegative(),
        before: z.coerce.number().finite().positive(),
        limit: z.coerce.number().int().min(1).max(5000).default(1000),
        execution_model: z
          .enum(['actual_contract', 'continuous_price', 'points'])
          .optional(),
      })
      .safeParse(c.req.query());
    if (!parsed.success || parsed.data.after >= parsed.data.before)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, state, store } = get(parsed.data.symbol);
    const { symbol, duration, after, before, limit } = parsed.data;
    const item =
      (await state.instrument(config.engine, symbol)) ??
      (historicalInstrument(symbol).kind === 'option'
        ? await state.viewInstrument(config.engine, symbol)
        : undefined);
    if (!item) return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    if (
      parsed.data.execution_model === 'continuous_price' &&
      (item.kind !== 'continuous' ||
        !continuousFamily(symbol) ||
        (!symbol.startsWith('KQ.m@') &&
          !isNearIndex(symbol) &&
          !supports(config.engine, item)))
    )
      return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    const bars = (
      await store.bars(config.engine, symbol, duration, {
        after: Math.floor(after),
        before: Math.ceil(before),
        limit,
        ...(item.kind === 'option' ||
        isNearIndex(symbol) ||
        ['continuous_price', 'points'].includes(
          parsed.data.execution_model ?? '',
        )
          ? { rebuildTicks: false }
          : {}),
      })
    ).filter((bar) => bar.time > after && bar.time < before);
    return c.json({
      engine: config.engine,
      bars,
      next: bars.length === limit ? bars.at(-1)!.time : null,
      dataPolicy: 'latest-corrected; freeze returned data before backtesting',
    });
  });
  api.get('/history/range', async (c) => {
    const parsed = z
      .object({
        symbol: symbolSchema,
        duration: z.coerce
          .number()
          .refine((value) => DURATIONS.some((d) => d === value)),
      })
      .safeParse(c.req.query());
    if (!parsed.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, store } = get(parsed.data.symbol);
    const [range] = await store.rows<{
      start: number | null;
      end: number | null;
    }>(
      `SELECT toFloat64(minOrNull(time)) AS start, toFloat64(maxOrNull(time)) AS end FROM ${store.table('bars')} FINAL
       WHERE engine={engine:String} AND symbol={symbol:String} AND duration={duration:UInt32}`,
      {
        engine: config.engine,
        symbol: parsed.data.symbol,
        duration: String(
          derivedPeriod(parsed.data.duration, undefined, config.engine)
            ?.source ?? parsed.data.duration,
        ),
      },
    );
    return c.json(range ?? { start: null, end: null });
  });
  api.get('/contracts', async (c) => {
    const parsed = z
      .object({
        symbol: symbolSchema,
        mapping: z.literal('near_index').optional(),
        from: z.coerce.number().finite().nonnegative(),
        to: z.coerce.number().finite().positive(),
        after: z.coerce.number().finite().optional(),
      })
      .safeParse(c.req.query());
    if (!parsed.success || parsed.data.from >= parsed.data.to)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { state, config, store } = get(parsed.data.symbol);
    const { symbol, from, to, after } = parsed.data;
    const item = await state.instrument(config.engine, symbol);
    if (item?.kind !== 'continuous' || !continuousFamily(symbol))
      return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    if (
      parsed.data.mapping === 'near_index' &&
      isNearIndex(symbol) &&
      after === undefined
    ) {
      const mappings = await monitorNearMappings(
        store,
        config.engine,
        symbol,
        from,
        to,
        c.req.raw.signal,
      );
      return c.json({
        mappings,
        next: null,
        dataPolicy:
          'front month by adjusted delivery date or same-day observed quote',
      });
    }
    const rows = await store.rows<{ time: number; underlying: string }>(
      `SELECT time, underlying FROM ${store.table('quotes')} FINAL
       WHERE engine = {engine:String} AND symbol = {symbol:String}
         AND time > {after:Float64} AND time < {to:Float64} ORDER BY time LIMIT 1000`,
      {
        engine: config.engine,
        symbol,
        after: String(after ?? from),
        to: String(to),
      },
    );
    const initial =
      after === undefined
        ? await store.rows<{ time: number; underlying: string }>(
            `SELECT time, underlying FROM ${store.table('quotes')} FINAL
       WHERE engine = {engine:String} AND symbol = {symbol:String} AND time <= {from:Float64}
       ORDER BY time DESC LIMIT 1`,
            { engine: config.engine, symbol, from: String(from) },
          )
        : [];
    return c.json({
      mappings: [...initial, ...rows],
      next: rows.length === 1000 ? rows.at(-1)!.time : null,
      dataPolicy:
        'observed mappings; missing or empty mappings are not inferred from the current contract',
    });
  });
  api.post('/sessions', async (c) => {
    prune();
    const parsed = z
      .object({ symbols: z.array(symbolSchema).min(1).max(100) })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, state, store, feed } = get();
    const sources = [
      ...new Set(
        parsed.data.symbols.map((symbol) => get(symbol).config.engine),
      ),
    ];
    if (sources.some((engine) => !marketEngines(config).includes(engine)))
      return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    if (parsed.data.symbols.some((s) => get(s).status().state === 'standby'))
      return c.json({ code: 'CONNECT_TO_ACTIVE_COLLECTOR' }, 409);
    const owner = c.get('userId');
    if (
      [...sessions.values()].filter((s) => s.owner === owner).length +
        (pending.get(owner) ?? 0) >=
      8
    )
      return c.json({ code: 'SDK_SESSION_LIMIT' }, 429);
    pending.set(owner, (pending.get(owner) ?? 0) + 1);
    try {
      const symbols = [...new Set(parsed.data.symbols)];
      for (const symbol of symbols) {
        const engine = get(symbol).config.engine;
        const item = await state.instrument(engine, symbol);
        if (!item || item.kind === 'option' || !supports(engine, item))
          return c.json({ code: 'UNSUPPORTED_INSTRUMENT', symbol }, 400);
      }
      const cursor = feed.cursor;
      const serverTime = Date.now() / 1000;
      const initialQuotes = await readByEngine(
        config,
        symbols,
        (engine, group) => store.quotes(engine, group),
      );
      const retained = new Set(symbols);
      for (const quote of initialQuotes) {
        if (!continuousFamily(quote.symbol) || !quote.underlying) continue;
        const contract = await state.instrument(
          get(quote.underlying).config.engine,
          quote.underlying,
        );
        if (contract?.kind === 'future' && !contract.expired)
          retained.add(contract.symbol);
      }
      // The collector already subscribes to the dated future for a near alias.
      // Keep it in the feed filter, without leasing every past delivery forever.
      const near =
        symbols.length === 1 && symbols[0].startsWith(NEAR_PREFIX)
          ? symbols[0]
          : undefined;
      const id = randomUUID();
      if (!(await retain(owner, id, near ? [near] : [...retained])))
        return c.json({ code: 'SUBSCRIPTION_LIMIT' }, 409);
      sessions.set(id, {
        owner,
        symbols: retained,
        near,
        expires: Date.now() + 120_000,
      });
      return c.json(
        {
          id,
          cursor,
          engine: sources[0],
          engines: sources,
          expiresIn: 120,
          serverTime,
          initialQuotes,
        },
        201,
      );
    } finally {
      const count = (pending.get(owner) ?? 1) - 1;
      if (count) pending.set(owner, count);
      else pending.delete(owner);
    }
  });
  api.get('/sessions/:id/events', async (c) => {
    prune();
    const session = sessions.get(c.req.param('id'));
    if (!session || session.owner !== c.get('userId'))
      return c.json({ code: 'SDK_SESSION_NOT_FOUND' }, 404);
    const { feed, status } = get([...session.symbols][0]);
    if ([...session.symbols].some((s) => get(s).status().state === 'standby'))
      return c.json({ code: 'CONNECT_TO_ACTIVE_COLLECTOR' }, 409);
    const cursor = c.req.query('cursor') ?? '';
    const symbols = new Set(session.symbols);
    const result = feed.read(cursor, symbols);
    if (!result)
      return c.json(
        {
          code: 'SDK_EVENT_GAP',
          message: '事件游标已失效，请重新预热后恢复策略',
        },
        409,
      );
    const { near } = session;
    if (near) {
      for (const batch of result.batches) {
        for (const quote of batch.quotes) {
          if (quote.symbol !== near || !quote.underlying) continue;
          symbols.clear();
          symbols.add(near);
          symbols.add(quote.underlying);
        }
      }
    }
    if (
      !(await retain(
        session.owner,
        c.req.param('id'),
        near ? [near] : [...symbols],
      ))
    )
      return c.json({ code: 'SUBSCRIPTION_LIMIT' }, 409);
    session.symbols = symbols;
    session.expires = Date.now() + 120_000;
    return c.json({ ...result, status: status() });
  });
  api.delete('/sessions/:id', async (c) => {
    const session = sessions.get(c.req.param('id'));
    if (!session || session.owner !== c.get('userId'))
      return c.json({ code: 'SDK_SESSION_NOT_FOUND' }, 404);
    const groups = groupByEngine(get().config, [...session.symbols]);
    await Promise.all(
      [...groups.values()].map((group) =>
        get(group[0]).subscriptions.release(session.owner, c.req.param('id')),
      ),
    );
    sessions.delete(c.req.param('id'));
    return c.json({ closed: true });
  });
  return api;
}
