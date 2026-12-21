import { Hono } from 'hono';
import { z } from 'zod';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import { marketEngine, marketEngines, readByEngine } from './market-engines.js';
import { NEAR_PREFIX, type Engine, type SyncStatus } from '../shared.js';
import type { QuantConfig } from './config.js';
import type { StateStore } from './state-store.js';
import type { ProductSyncStore } from './product-sync/store.js';
import type { MarketStore } from './clickhouse.js';
import type { StrategySubscriptions } from './sdk/subscriptions.js';
import type { MonitorStore } from './signals/store.js';
import type { TradeReader } from './trades/service.js';
import { supports, symbolSchema } from './symbols.js';
import {
  marketBarsQuery,
  readChartBars,
  spotMinuteQuery,
} from './market-bars.js';
import { footprintQuery, readFootprint } from './footprint.js';
import { readVolumeProfile, volumeProfileQuery } from './volume-profile.js';
import type { SyncWorker } from './worker.js';
import { streamBars } from './bar-stream.js';
import {
  monitorMarketEngine,
  readMonitorMarketBars,
} from './signals/market.js';
import { StrategyError } from './strategies/schema.js';
import { basisProduct, parseBasisReferences } from '../rolling-basis.js';
import { basisQuery, readRollingBasis } from './rolling-basis.js';
import {
  gexScopes,
  isBinanceAnalytics,
  supportsGex,
  type AtmIvSeries,
  type GexResult,
} from '../gex.js';
import { readGex } from './gex/snapshot.js';
import { atmIvQuery, readAtmIvSeries } from './gex/series.js';
import { ReadCache } from './read-cache.js';

export function marketViewRoutes(
  get: () => {
    config: QuantConfig;
    state: StateStore;
    store: MarketStore;
    subscriptions: StrategySubscriptions;
    products?: Pick<ProductSyncStore, 'liveTargets'>;
    monitors: MonitorStore;
    trades: TradeReader;
    status: (engine?: Engine) => SyncStatus;
    collectorFor?: (
      engine: Engine,
    ) => Pick<SyncWorker, 'collecting' | 'barFeed' | 'pendingBars'> | undefined;
    checkAccess?: (userId: string) => Promise<void>;
    subscriptionsFor?: (engine: Engine) => StrategySubscriptions | undefined;
  },
) {
  const api = new Hono<PluginHttpEnv>();
  const gexCache = new WeakMap<MarketStore, ReadCache<GexResult>>();
  const atmIvCache = new WeakMap<MarketStore, ReadCache<AtmIvSeries>>();
  api.get('/gex', async (c) => {
    const query = z
      .object({
        symbol: symbolSchema,
        asOf: z.coerce.number().int().positive().max(4_102_444_800),
        scope: z.enum(gexScopes).default('near'),
      })
      .safeParse(c.req.query());
    if (!query.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, state, store } = get();
    const { symbol, scope } = query.data;
    const engine = marketEngine(config, symbol);
    if (!supportsGex(symbol, marketEngines(config)))
      return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    if (!(await state.viewInstrument(engine, symbol)))
      return c.json({ code: 'INSTRUMENT_NOT_FOUND' }, 404);
    const minute =
      Math.floor(Math.min(query.data.asOf, Date.now() / 1000) / 60) * 60;
    if (engine === 'binance')
      return c.json(
        await store.binanceIndicators.exposure(symbol, minute, scope),
      );
    let cache = gexCache.get(store);
    if (!cache) {
      cache = new ReadCache(12_000, 128);
      gexCache.set(store, cache);
    }
    c.req.raw.signal.throwIfAborted();
    // Concurrent readers share this short calculation independently of client disconnects.
    return c.json(
      await cache.read([config.engine, symbol, minute, scope].join(':'), () =>
        readGex(
          store,
          symbol,
          minute,
          scope,
          AbortSignal.timeout(30_000),
          config.engine,
        ),
      ),
    );
  });
  api.post('/atm-iv', async (c) => {
    const symbol = symbolSchema.safeParse(c.req.query('symbol'));
    const query = atmIvQuery.safeParse(await c.req.json().catch(() => null));
    if (!symbol.success || !query.success)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, state, store } = get();
    const engine = marketEngine(config, symbol.data);
    if (!supportsGex(symbol.data, marketEngines(config)))
      return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    if (!(await state.viewInstrument(engine, symbol.data)))
      return c.json({ code: 'INSTRUMENT_NOT_FOUND' }, 404);
    if (engine === 'binance') {
      c.req.raw.signal.throwIfAborted();
      return c.json(
        await readAtmIvSeries(
          store,
          symbol.data,
          query.data,
          AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(30_000)]),
          config.engine,
        ),
      );
    }
    let cache = atmIvCache.get(store);
    if (!cache) {
      cache = new ReadCache(12_000, 64);
      atmIvCache.set(store, cache);
    }
    const asOf =
      query.data.asOf !== undefined
        ? Math.floor(Math.min(query.data.asOf, Date.now() / 1000) / 60) * 60
        : Math.floor(Date.now() / 60_000) * 60;
    const normalized = { ...query.data, asOf };
    c.req.raw.signal.throwIfAborted();
    return c.json(
      await cache.read(
        JSON.stringify([config.engine, symbol.data, normalized]),
        () =>
          readAtmIvSeries(
            store,
            symbol.data,
            normalized,
            AbortSignal.timeout(30_000),
            config.engine,
          ),
      ),
    );
  });
  api.post('/market-view/:id', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    const input = z
      .strictObject({
        symbol: symbolSchema,
        purpose: z.literal('paper').optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!id.success || !input.success)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, state, store, subscriptions, products, subscriptionsFor } =
      get();
    const { symbol } = input.data;
    const engine = marketEngine(config, symbol);
    const instrument = await state.viewInstrument(engine, symbol);
    if (!instrument) return c.json({ code: 'INSTRUMENT_NOT_FOUND' }, 404);
    const live =
      marketEngines(config).includes(engine) && supports(engine, instrument);
    const paper = input.data.purpose === 'paper' && engine === 'tqsdk';
    if (live && paper && (await products?.liveTargets())?.has(symbol))
      return c.json({ instrument, engine, mode: 'live' });
    if (
      live &&
      (await (subscriptionsFor?.(engine) ?? subscriptions).retainView(
        c.get('userId'),
        id.data,
        symbol,
        paper,
      ))
    )
      return c.json({ instrument, engine, mode: 'live' });
    const availableDurations = await store.storedDurations(engine, symbol);
    return c.json({
      instrument,
      engine,
      mode: live ? 'limit' : 'history',
      availableDurations,
    });
  });
  api.delete('/market-view/:id', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    const symbol = symbolSchema.safeParse(c.req.query('symbol'));
    if (!id.success || !symbol.success)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const deps = get();
    const engine = marketEngine(deps.config, symbol.data);
    await (deps.subscriptionsFor?.(engine) ?? deps.subscriptions).releaseView(
      c.get('userId'),
      id.data,
      symbol.data,
      c.req.query('purpose') === 'paper' && engine === 'tqsdk',
    );
    return c.json({ closed: true });
  });
  api.get('/snapshot', async (c) => {
    const { config, state, store, status: currentStatus } = get();
    const selected = symbolSchema.optional().safeParse(c.req.query('symbol'));
    if (!selected.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const list = await state.watchlist(c.get('userId'), config.engine);
    const engine = marketEngine(config, selected.data ?? list[0]?.symbol);
    const local = currentStatus(engine);
    const status: SyncStatus =
      !marketEngines(config).includes(engine) ||
      (config.clickhouseReadOnly && local.state !== 'standby')
        ? local
        : ((await state.writerStatus(engine)) ?? local);
    if (
      status.updatedAt &&
      Date.now() - new Date(status.updatedAt).getTime() >
        Math.max(30000, config.flushSeconds * 3000)
    ) {
      status.state = 'error';
      status.message = '同步心跳已超时，正在恢复连接';
    }
    const symbols = list.map((item) => item.symbol);
    if (selected.data && !symbols.includes(selected.data)) {
      if (!(await state.viewInstrument(engine, selected.data)))
        return c.json({ code: 'INSTRUMENT_NOT_FOUND' }, 404);
      symbols.push(selected.data);
    }
    const [quotes, orderBooks] = await Promise.all([
      readByEngine(config, symbols, (source, group) =>
        store.quotes(source, group),
      ),
      readByEngine(config, symbols, (source, group) =>
        store.orderBooks(source, group),
      ),
    ]);
    if (status.tickValidation) {
      const visible = new Set([
        ...symbols,
        ...quotes.map((quote) => quote.underlying).filter(Boolean),
      ]);
      status.tickValidation = status.tickValidation.filter((item) =>
        visible.has(item.symbol),
      );
    }
    return c.json({
      status,
      engines: marketEngines(config),
      // An imported series can enter a watchlist while the live catalog is still loading.
      selectedNear: selected.data?.startsWith(NEAR_PREFIX)
        ? list.find((item) => item.symbol === selected.data)
        : undefined,
      quotes,
      orderBooks,
      basisReferences: parseBasisReferences(config.basisSpotReferences ?? ''),
    });
  });
  api.get('/rolling-basis', async (c) => {
    const query = basisQuery.safeParse(c.req.query());
    if (!query.success) return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, state, store } = get();
    const { symbol } = query.data;
    const engine = marketEngine(config, symbol);
    const family = basisProduct(symbol);
    const spot =
      family && parseBasisReferences(config.basisSpotReferences ?? '')[family];
    if (!spot) return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    const item = await state.viewInstrument(engine, symbol);
    if (!item) return c.json({ code: 'INSTRUMENT_NOT_FOUND' }, 404);
    if (!['future', 'continuous'].includes(item.kind))
      return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    return c.json({
      spot,
      points: await readRollingBasis(
        store,
        engine,
        item,
        spot,
        query.data,
        c.req.raw.signal,
        undefined,
        marketEngine(config, spot),
      ),
    });
  });
  api.get('/bars/:mode?', async (c) => {
    const mode = c.req.param('mode');
    if (mode && mode !== 'stream') return c.notFound();
    const { config, store, state, monitors, collectorFor, checkAccess } = get();
    const symbol = symbolSchema.safeParse(c.req.query('symbol'));
    const schema =
      symbol.data?.startsWith('BINANCE.') && c.req.query('duration') === '60'
        ? spotMinuteQuery
        : marketBarsQuery;
    const query = schema.safeParse(c.req.query());
    if (!symbol.success || !query.success)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { duration, before, after, around, limit } = query.data;
    const monitor = c.req.query('monitor');
    const owner = c.get('userId');
    let engine = marketEngine(config, symbol.data);
    if (monitor) {
      try {
        if (!mode)
          return c.json(
            await readMonitorMarketBars(
              monitors,
              store,
              owner,
              monitor,
              symbol.data,
              query.data,
              readChartBars,
            ),
          );
        engine = await monitorMarketEngine(
          monitors,
          owner,
          monitor,
          symbol.data,
        );
      } catch (error) {
        if (error instanceof StrategyError)
          return c.json({ code: error.code }, error.status);
        throw error;
      }
    } else if (!(await state.viewInstrument(engine, symbol.data))) {
      return c.json({ code: 'INSTRUMENT_NOT_FOUND' }, 404);
    }
    if (mode === 'stream') {
      if (before !== undefined || after !== undefined || around !== undefined)
        return c.json({ code: 'VALIDATION_ERROR' }, 400);
      const collector = collectorFor?.(engine);
      if (!collector?.collecting)
        return c.json({ code: 'REMOTE_COLLECTOR' }, 503);
      return streamBars({
        engine,
        symbol: symbol.data,
        duration,
        limit,
        store,
        daily: duration === 60 && c.req.query('daily') === '1',
        feed: collector.barFeed,
        pending: () => collector.pendingBars(symbol.data),
        signal: c.req.raw.signal,
        check: async () => {
          await checkAccess?.(owner);
          if (monitor)
            await monitorMarketEngine(monitors, owner, monitor, symbol.data);
        },
      });
    }
    return c.json(await readChartBars(store, engine, symbol.data, query.data));
  });
  api.post('/footprint', async (c) => {
    const symbol = symbolSchema.safeParse(c.req.query('symbol'));
    const query = footprintQuery.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!symbol.success || !query.success)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const { config, state, store, trades } = get();
    const engine = marketEngine(config, symbol.data);
    if (!(await state.viewInstrument(engine, symbol.data)))
      return c.json({ code: 'INSTRUMENT_NOT_FOUND' }, 404);
    if (isBinanceAnalytics(symbol.data))
      return c.json(
        await store.binanceIndicators.footprint(
          symbol.data,
          query.data.starts,
          query.data.duration,
          Date.now() / 1000,
          query.data.ends,
        ),
      );
    if (symbol.data.startsWith('BINANCE.'))
      return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    return c.json(
      await readFootprint(
        store,
        symbol.data,
        query.data.starts,
        query.data.duration,
        trades,
        AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(55_000)]),
        undefined,
        undefined,
        query.data.ends,
      ),
    );
  });
  api.get('/volume-profile', async (c) => {
    const { config, store, state, trades } = get();
    const symbol = symbolSchema.safeParse(c.req.query('symbol'));
    const query = volumeProfileQuery.safeParse(c.req.query());
    if (!symbol.success || !query.success)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    const engine = marketEngine(config, symbol.data);
    const item = await state.viewInstrument(engine, symbol.data);
    if (!item) return c.json({ code: 'INSTRUMENT_NOT_FOUND' }, 404);
    if (symbol.data.startsWith('BINANCE.'))
      return c.json({ code: 'UNSUPPORTED_INSTRUMENT' }, 400);
    return c.json(
      await readVolumeProfile(
        store,
        engine,
        symbol.data,
        query.data,
        trades,
        c.req.raw.signal,
        item.underlying,
      ),
    );
  });
  return api;
}
