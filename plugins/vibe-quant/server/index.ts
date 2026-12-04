import { Hono } from 'hono';
import { z } from 'zod';
import type {
  PluginContext,
  PluginHttpEnv,
  PluginServer,
} from '@app/plugin-sdk/server';
import { parseConfig, type QuantConfig } from './config.js';
import { readChartExtras } from './chart-image/context.js';
import { MarketStore } from './clickhouse.js';
import { StateStore } from './state-store.js';
import { migrateState } from './migrate-state.js';
import { SyncWorker } from './worker.js';
import { symbolSchema } from './symbols.js';
import { watchlistRoutes } from './watchlist-routes.js';
import { ProductSyncStore } from './product-sync/store.js';
import { productSyncRoutes } from './product-sync/routes.js';
import {
  createPreviewCalculator,
  readOptionPreview,
} from './product-sync/option-preview.js';
import { ensurePython } from './python.js';
import { StrategyFeed } from './sdk/feed.js';
import { StrategySubscriptions } from './sdk/subscriptions.js';
import { strategyDataRoutes } from './sdk/routes.js';
import { StrategyStore } from './strategies/store.js';
import { migrateStrategies } from './strategies/migrate.js';
import { strategyRoutes } from './strategies/routes.js';
import { BacktestWorker } from './strategies/runner.js';
import { PaperStrategyStore } from './paper-strategies/store.js';
import { PaperStrategyWorker } from './paper-strategies/worker.js';
import { optionMode } from '../option-selection.js';
import { paperTradingRoutes } from './paper-trading/routes.js';
import { marketViewRoutes } from './market-view.js';
import { createQuantMastra } from '../mastra/index.js';
import { NewsStore } from './news/store.js';
import { NewsWorker } from './news/worker.js';
import { NewsClassificationWorker } from './news/classification-worker.js';
import { newsRoutes } from './news/routes.js';
import { TradeService } from './trades/service.js';
import { MonitorStore } from './signals/store.js';
import { SignalWorker } from './signals/worker.js';
import { signalServiceId } from './signals/service-scope.js';
import { FactorStore } from './factors/store.js';
import { FactorService } from './factors/service.js';
import { factorRoutes } from './factors/routes.js';
import { signalRoutes } from './signals/routes.js';
import {
  StrategyReplaySessions,
  strategyReplayRoutes,
} from './signals/replay.js';

export default function createServer(context: PluginContext): PluginServer {
  let config: QuantConfig;
  let store: MarketStore;
  let state: StateStore;
  let products: ProductSyncStore;
  let worker: SyncWorker | undefined;
  let feed: StrategyFeed;
  let paperFeed: StrategyFeed;
  let paperWorker: PaperStrategyWorker | undefined;
  const paper = new PaperStrategyStore(context.database, () => ({
    config,
    state,
    store,
  }));
  let subscriptions: StrategySubscriptions;
  let records: StrategyStore;
  let backtests: BacktestWorker | undefined;
  let news: NewsStore;
  let newsWorker: NewsWorker | undefined;
  let classificationWorker: NewsClassificationWorker | undefined;
  let trades: TradeService;
  let monitors: MonitorStore;
  let signals: SignalWorker | undefined;
  let factors: FactorStore;
  let factorService: FactorService;
  const replays = new StrategyReplaySessions(context, () => ({
    records,
    monitors,
    state,
    store,
    config,
  }));
  const api = new Hono<PluginHttpEnv>();
  api.route(
    '/paper-trading',
    paperTradingRoutes(
      context.database,
      () => ({ config, state, store }),
      paper,
    ),
  );
  api.route(
    '/factors',
    factorRoutes(context, () => ({ records: factors, service: factorService })),
  );
  api.route('/strategies', strategyReplayRoutes(replays));
  api.route(
    '/strategies',
    signalRoutes(() => ({
      records,
      monitors,
      state,
      config,
      wake: () => signals?.wake(true),
    })),
  );
  api.route(
    '/news',
    newsRoutes(() => ({
      store: news,
      config,
      resolveTextModel: context.resolveTextModel,
      settingsChanged: () => classificationWorker?.settingsChanged(),
    })),
  );
  api.route(
    '/strategies',
    strategyRoutes(
      context,
      () => records,
      () => ({
        config,
        state,
        store,
        trades,
        wake: () => backtests?.wake(),
      }),
    ),
  );
  api.onError((_error, c) =>
    c.json({ code: 'MARKET_SERVICE_UNAVAILABLE' }, 503),
  );
  const sdkApi = strategyDataRoutes(() => ({
    config,
    store,
    state,
    feed,
    subscriptions,
    status: () => worker!.getStatus(),
  }));
  api.route('/sdk', sdkApi);
  api.route(
    '/',
    watchlistRoutes(() => ({ config, state, store })),
  );
  const calculatePreview = createPreviewCalculator(
    context.runtime.paths.pluginRoot,
    (signal) => ensurePython(context.runtime, signal),
  );
  api.route(
    '/product-sync',
    productSyncRoutes(
      () => ({ config, products }),
      (userId, symbol, mode, signal) =>
        readOptionPreview(
          products,
          store,
          calculatePreview,
          userId,
          symbol,
          mode,
          signal,
        ),
    ),
  );
  api.route(
    '/',
    marketViewRoutes(() => ({
      config,
      products,
      state,
      store,
      subscriptions,
      monitors,
      trades,
      status: () => worker!.getStatus(),
    })),
  );
  api.get('/ticks/validation', async (c) => {
    const symbol = symbolSchema.safeParse(c.req.query('symbol'));
    const day = z.iso.date().safeParse(c.req.query('tradingDay'));
    if (!symbol.success || !day.success)
      return c.json({ code: 'VALIDATION_ERROR' }, 400);
    if (!(await state.owns(c.get('userId'), symbol.data)))
      return c.json({ code: 'NOT_IN_WATCHLIST' }, 404);
    if (config.engine !== 'tqsdk')
      return c.json({ code: 'TICK_ENGINE_UNSUPPORTED' }, 400);
    let sourceSymbol = symbol.data;
    if (sourceSymbol.startsWith('KQ.m@')) {
      const [quote] = await store.quotes(config.engine, [sourceSymbol]);
      if (!quote?.underlying)
        return c.json({ code: 'TICK_UNDERLYING_UNAVAILABLE' }, 409);
      sourceSymbol = quote.underlying;
    }
    return c.json({
      requestedSymbol: symbol.data,
      ...(await store.validateTickVolumes(
        config.engine,
        sourceSymbol,
        day.data,
      )),
    });
  });
  const stop = async () => {
    await paperWorker?.shutdown();
    paperWorker = undefined;
    await factorService?.stop();
    await replays.stop();
    await signals?.stop();
    signals = undefined;
    await trades?.stop();
    await classificationWorker?.stop();
    classificationWorker = undefined;
    await newsWorker?.stop();
    newsWorker = undefined;
    await backtests?.stop();
    backtests = undefined;
    await worker?.stop();
    worker = undefined;
  };
  return {
    api,
    ...createQuantMastra(context, () => ({
      market: store,
      paper,
      chartExtras: (request) => readChartExtras(store, config, trades, request),
      factors,
      factorService,
      records,
      state,
      news,
      config,
      wake: () => backtests?.wake(),
    })),
    async onEnable({ config: values }) {
      config = parseConfig(values);
      state = new StateStore(config);
      await state.initialize();
      await migrateState(context, state);
      const count = (await state.subscriptions(config.engine)).length;
      if (count > config.maxSubscriptions)
        throw new Error(
          '当前启用的自选数量超过订阅上限，请先提高上限或暂停多余订阅',
        );
      store = new MarketStore(config);
      await store.initialize();
      products = new ProductSyncStore(config);
      if (config.engine === 'tqsdk') await products.initialize();
      trades = new TradeService(config);
      await trades.initialize();
      records = new StrategyStore(config);
      await records.initialize();
      factors = new FactorStore(config);
      await factors.initialize();
      factorService = new FactorService(context, factors, {
        store,
        state,
        config,
      });
      await migrateStrategies(context.database, records);
      const serviceId = await signalServiceId(context.database);
      monitors = new MonitorStore(config, serviceId);
      await monitors.initialize();
      news = new NewsStore(config, serviceId);
      await news.initialize();
      if (config.newsEnabled && !context.web)
        throw new Error('资讯采集需要宿主 web_fetch 服务，请升级宿主后重试');
      feed = new StrategyFeed();
      paperFeed = new StrategyFeed(100_000, true);
      subscriptions = new StrategySubscriptions(config);
      worker = new SyncWorker(
        context,
        config,
        store,
        state,
        undefined,
        (batch) => {
          feed.publish(batch);
          paperFeed.publish(batch);
        },
        products,
      );
      worker.start();
      if (context.triggerThread) {
        paperWorker = new PaperStrategyWorker(
          context.database,
          {
            config,
            state,
            store,
            assertAccess: (owner) => context.assertEnabled(owner),
            feed: paperFeed,
            subscriptions,
            status: () => worker!.getStatus(),
            select: async (
              owner,
              signalSymbol,
              direction,
              quantity,
              time,
              signal,
            ) => {
              if (config.engine !== 'tqsdk') return null;
              let source = signalSymbol;
              if (source.startsWith('KQ.m@')) {
                const [main] = await store.quotes(config.engine, [source]);
                if (!main?.underlying || Math.abs(main.time - time) > 90)
                  return null;
                source = main.underlying;
              }
              const picked = await readOptionPreview(
                products,
                store,
                calculatePreview,
                owner,
                source,
                optionMode,
                signal,
                { time, quantity },
              );
              return (direction === 'long' ? picked.call : picked.put) ?? null;
            },
          },
          context.triggerThread,
        );
        paperWorker.start();
      }
      signals = new SignalWorker(
        context,
        monitors,
        records,
        async (owner, path, init) => {
          // In-process transport reuses the SDK route validation; no session cookies or public bypass.
          const bridge = new Hono<PluginHttpEnv>();
          bridge.use('*', async (c, next) => {
            c.set('userId', owner);
            c.set('isAdmin', true);
            await next();
          });
          bridge.route('/', sdkApi);
          return bridge.request(`http://monitor${path}`, init);
        },
        () => worker!.getStatus(),
        undefined,
        () => config,
      );
      signals.start();
      backtests = new BacktestWorker(context, records, {
        config,
        store,
        state,
      });
      backtests.start();
      if (context.resolveTextModel) {
        classificationWorker = new NewsClassificationWorker(
          news.classification,
          context.resolveTextModel,
          () => products.commodityProducts(),
        );
        classificationWorker.start();
      }
      if (config.newsEnabled && context.web) {
        newsWorker = new NewsWorker(config, news, context.web);
        newsWorker.start();
      }
    },
    onDisable: stop,
    dispose: stop,
  };
}
