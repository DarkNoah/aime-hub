import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import { marketViewRoutes } from '../server/market-view.js';
import type { TradeService } from '../server/trades/service.js';
import type { MonitorStore } from '../server/signals/store.js';
import type { Engine, SyncStatus, Instrument } from '../shared.js';
import { parseConfig } from '../server/config.js';
import { MarketStore } from '../server/clickhouse.js';
import { marketEngine, marketEngines } from '../server/market-engines.js';
import { StateStore } from '../server/state-store.js';
import { StrategyFeed } from '../server/sdk/feed.js';
import { strategyDataRoutes } from '../server/sdk/routes.js';
import { StrategySubscriptions } from '../server/sdk/subscriptions.js';
import { watchlistRoutes } from '../server/watchlist-routes.js';

const config = parseConfig({
  engine: 'tdx',
  tdxServers: '127.0.0.1:7709',
  tqUser: 'test',
  tqPassword: 'test',
  clickhouseUrl: 'http://127.0.0.1:18124',
  clickhouseDatabase: 'quant_multi_' + randomUUID().replaceAll('-', ''),
  clickhouseUser: 'test',
  clickhousePassword: 'test-only-local',
  beforeOpenMinutes: 5,
  afterCloseMinutes: 10,
  historyBars: 100,
  flushSeconds: 1,
  pollSeconds: 5,
  maxSubscriptions: 1,
});
const btc = 'BINANCE.BTCUSDT',
  eth = 'BINANCE.ETHUSDT',
  future = 'CFFEX.IM2612',
  stock = 'SSE.600000';

test('routes equity, equity options, futures and spot pairs without switching the configured equity feed', () => {
  assert.deepEqual(marketEngines(config), ['tdx', 'tqsdk', 'binance']);
  for (const [symbol, engine] of [
    [stock, 'tdx'],
    ['SSE.10000001', 'tqsdk'],
    [future, 'tqsdk'],
    ['KQ.m@CFFEX.IM', 'tqsdk'],
    [btc, 'binance'],
  ]) {
    assert.equal(marketEngine(config, symbol), engine);
  }
  assert.deepEqual(
    marketEngines({ ...config, tqPassword: '', binanceEnabled: false }),
    ['tdx'],
  );
});

test('concurrent identical market reads share one request per engine, and failed reads are retried', async () => {
  const store = new MarketStore(config);
  let calls = 0;
  let fail = true;
  store.request = async () => {
    calls++;
    await Promise.resolve();
    if (fail) throw new Error('temporary');
    return '{"data":[]}';
  };
  const query = () => store.bars('binance', btc, 3600);
  const results = await Promise.allSettled([query(), query()]);
  assert.equal(calls, 1);
  assert.ok(results.every((r) => r.status === 'rejected'));
  fail = false;
  await Promise.all([query(), query(), store.bars('tdx', btc, 3600)]);
  assert.equal(calls, 3);
  await Promise.all([
    store.quotes('binance', [btc, eth]),
    store.quotes('binance', [eth, btc, btc]),
    store.orderBooks('binance', [btc]),
    store.orderBooks('binance', [btc]),
  ]);
  assert.equal(calls, 5);
  await query();
  assert.equal(calls, 5);
});

test(
  'mixed catalogs, duplicate domestic symbols and per-engine subscription limits in ClickHouse',
  {
    skip: process.env.QUANT_INTEGRATION !== '1',
  },
  async (t) => {
    const state = new StateStore(config),
      store = new MarketStore(config);
    await state.request('CREATE DATABASE ' + config.clickhouseDatabase);
    t.after(() => state.request('DROP DATABASE ' + config.clickhouseDatabase));
    await state.initialize();
    await store.initialize();
    const instrument = (
      symbol: string,
      kind: Instrument['kind'],
      name = symbol,
    ): Instrument => ({
      symbol,
      name,
      kind,
      exchange: symbol.split('.')[0],
      product: '',
      underlying: '',
      priceTick: 0.01,
      expired: false,
    });
    await state.saveCatalog('tqsdk', [
      instrument(stock, 'stock', 'duplicate'),
      instrument(future, 'future'),
    ]);
    await state.saveCatalog('tdx', [instrument(stock, 'stock', 'equity')]);
    await state.saveCatalog('binance', [
      instrument(btc, 'crypto', 'BTC/USDT'),
      instrument(eth, 'crypto', 'ETH/USDT'),
    ]);
    const app = new Hono<PluginHttpEnv>();
    app.use('*', async (c, next) => {
      c.set('userId', 'reader');
      await next();
    });
    app.route(
      '/',
      watchlistRoutes(() => ({ config, state, store })),
    );
    const scopedSessions = new Map(
      marketEngines(config).map((engine) => [
        engine,
        new StrategySubscriptions({ ...config, engine }, config),
      ]),
    );
    const status = (engine: Engine = 'tdx') =>
      ({ engine, state: 'idle', updatedAt: null }) as SyncStatus;
    app.route(
      '/',
      marketViewRoutes(() => ({
        config,
        state,
        store,
        subscriptions: scopedSessions.get('tdx')!,
        subscriptionsFor: (engine) => scopedSessions.get(engine),
        status,
        trades: {} as TradeService,
        monitors: {} as MonitorStore,
      })),
    );
    const feed = new StrategyFeed();
    app.route(
      '/sdk',
      strategyDataRoutes((symbol) => {
        const engine = marketEngine(config, symbol);
        return {
          config: { ...config, engine },
          store,
          state,
          feed,
          subscriptions: scopedSessions.get(engine)!,
          status: () => status(engine),
        };
      }),
    );
    const search = await app.request('/instruments?paged=1');
    assert.equal(search.status, 200);
    const page = await search.json();
    assert.deepEqual(
      page.items.map((i: Instrument) => i.symbol),
      [btc, eth, future, stock],
    );
    assert.equal(page.items.at(-1).name, 'equity');
    for (const symbol of [btc, future, stock]) {
      const response = await app.request('/watchlist', {
        method: 'POST',
        body: JSON.stringify({ symbol }),
        headers: { 'content-type': 'application/json' },
      });
      assert.equal(response.status, 201);
    }
    assert.equal(await state.setWatch('other', btc, true, 'add'), 'ok');
    assert.equal(await state.setWatch('other', eth, true, 'add'), 'limit');
    const session = new StrategySubscriptions(
      { ...config, engine: 'binance' },
      config,
    );
    assert.equal(await session.retainView('viewer', randomUUID(), btc), true);
    for (const [engine, symbol] of [
      ['binance', btc],
      ['tdx', stock],
      ['tqsdk', future],
    ] as const) {
      assert.deepEqual(await state.subscriptions(engine), [symbol]);
    }
    assert.deepEqual(
      (await state.watchlist('reader', 'tdx')).map((item) => item.symbol),
      [btc, future, stock],
    );
    for (const [engine, symbol] of [
      ['tdx', stock],
      ['tqsdk', future],
      ['binance', btc],
    ] as const) {
      await store.write(
        engine,
        [
          {
            symbol,
            time: 120,
            last: 2,
            open: 1,
            high: 2,
            low: 1,
            preClose: 1,
            volume: 1,
            amount: 2,
            openInterest: null,
            bid: 1,
            ask: 2,
            underlying: '',
          },
        ],
        [
          {
            symbol,
            duration: 60,
            time: 120,
            open: 1,
            high: 2,
            low: 1,
            close: 2,
            volume: 1,
          },
        ],
      );
    }
    const snapshot = await (
      await app.request('/snapshot?symbol=' + btc)
    ).json();
    assert.equal(snapshot.status.engine, 'binance');
    assert.deepEqual(
      snapshot.quotes.map((q: { symbol: string }) => q.symbol).sort(),
      [btc, future, stock],
    );
    for (const symbol of [btc, future, stock]) {
      const response = await app.request('/bars?duration=60&symbol=' + symbol);
      assert.equal(response.status, 200);
      assert.equal((await response.json())[0]?.symbol, symbol);
    }
    const opened = await app.request('/sdk/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbols: [btc, future, stock, btc] }),
    });
    assert.equal(opened.status, 201);
    const sdk = await opened.json();
    assert.deepEqual(sdk.engines, ['binance', 'tqsdk', 'tdx']);
    assert.deepEqual(
      sdk.initialQuotes.map((q: { symbol: string }) => q.symbol),
      [btc, future, stock],
    );
    assert.equal(
      (
        await app.request(
          '/sdk/sessions/' + sdk.id + '/events?cursor=' + sdk.cursor,
        )
      ).status,
      200,
    );
    assert.equal(
      (await app.request('/sdk/sessions/' + sdk.id, { method: 'DELETE' }))
        .status,
      200,
    );
  },
);
