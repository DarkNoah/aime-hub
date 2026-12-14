import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import { marketViewRoutes } from '../server/market-view.js';
import type { TradeService } from '../server/trades/service.js';
import type { MonitorStore } from '../server/signals/store.js';
import type { Engine, SyncStatus, Instrument, Bar } from '../shared.js';
import { parseConfig } from '../server/config.js';
import { MarketStore } from '../server/clickhouse.js';
import { marketEngine, marketEngines } from '../server/market-engines.js';
import { StateStore } from '../server/state-store.js';
import { StrategyFeed } from '../server/sdk/feed.js';
import { strategyDataRoutes } from '../server/sdk/routes.js';
import { StrategySubscriptions } from '../server/sdk/subscriptions.js';
import { watchlistRoutes } from '../server/watchlist-routes.js';
import type { OptionChain, TradeMinute } from '../server/binance/indicators.js';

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

test('option minutes merge only confirmed collector rows with the archive and respect the cursor', async (t) => {
  const start = 1797214560;
  const now = t.mock.method(Date, 'now', () => (start + 59) * 1000);
  const minuteFeed = new StrategyFeed();
  const call = 'CFFEX.MO2612-C-6300',
    put = 'CFFEX.MO2612-P-6300',
    index = 'SSE.000852';
  const row = (symbol: string, close: number, time = start): Bar => ({
    symbol,
    time,
    duration: 60,
    open: close,
    high: close,
    low: close,
    close,
    volume: 10,
  });
  minuteFeed.publish({ quotes: [], bars: [row(call, 1), row(put, 2)] });
  now.mock.mockImplementation(() => (start + 61) * 1000);
  minuteFeed.publish({
    quotes: [],
    bars: [
      row(put, 3),
      row(index, 6360),
      row(future, 6350),
      row(call, 4, start + 60),
      { ...row(call, 5), duration: 300 },
    ],
  });
  minuteFeed.publish({ quotes: [], bars: [row(put, 6)] });
  const archived = [row(put, 2, start - 60), row(index, 6359)];
  const store = {
    table: () => 'bars',
    rows: (_sql: string, p: { afterTime: string; afterSymbol: string }) =>
      archived.filter(
        (b) =>
          b.time > Number(p.afterTime) ||
          (b.time === Number(p.afterTime) && b.symbol > p.afterSymbol),
      ),
  } as unknown as MarketStore;
  const app = strategyDataRoutes((symbol) => ({
    config: { ...config, engine: marketEngine(config, symbol) },
    store,
    state: {} as StateStore,
    feed: new StrategyFeed(),
    optionMinuteFeed: minuteFeed,
    subscriptions: new StrategySubscriptions(config),
    status: () => ({ state: 'idle' }) as SyncStatus,
  }));
  const url = `/option-minutes?symbols=${call},${put},${index}&start=${start - 60}&end=${start + 120}`;
  assert.deepEqual(await (await app.request(url)).json(), {
    bars: [archived[0], row(put, 6), row(index, 6360)],
    next: null,
  });
  assert.deepEqual(
    await (
      await app.request(`${url}&after_time=${start}&after_symbol=${put}`)
    ).json(),
    {
      bars: [row(index, 6360)],
      next: null,
    },
  );
  const indexOnly = `/option-minutes?symbols=${index}&start=${start}&end=${start + 60}`;
  assert.deepEqual(await (await app.request(indexOnly)).json(), {
    bars: [row(index, 6360)],
    next: null,
  });
});

const minute: TradeMinute = {
  symbol: btc,
  time: 120,
  through: 180,
  lastId: 9,
  prices: [100],
  buys: [0.25],
  sells: [0.125],
};
const frame: OptionChain = {
  symbol: btc,
  time: 170,
  spot: 100,
  chain: [
    {
      symbol: 'BTC-C',
      right: 'C',
      strike: 100,
      expiry: '2026-12-06T08:00:00.000Z',
      multiplier: 0.1,
      price: 3,
      oi: 10,
      gamma: 0.02,
      iv: 0.5,
      delta: 0.5,
    },
    {
      symbol: 'BTC-P',
      right: 'P',
      strike: 100,
      expiry: '2026-12-06T08:00:00.000Z',
      multiplier: 0.1,
      price: 3,
      oi: 5,
      gamma: 0.02,
      iv: 0.5,
      delta: -0.5,
    },
  ],
};

test('read-only Binance snapshots share concurrent reads, retain exact volumes, and respect replay cutoffs', async () => {
  const store = new MarketStore({ ...config, clickhouseReadOnly: true });
  let queries = 0;
  store.request = async () => {
    queries++;
    return '{"data":[]}';
  };
  await store.write('binance', [], [], [], undefined, [], [minute], [frame]);
  const fp = () => store.binanceIndicators.footprint(btc, [120], 60, 180);
  const [a, b] = await Promise.all([fp(), fp()]);
  assert.equal(queries, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a.bars[0]?.levels, [
    { price: 100, buy: 0.25, sell: 0.125, unknown: 0 },
  ]);
  assert.deepEqual(
    (await store.binanceIndicators.footprint(btc, [120], 60, 150)).bars,
    [],
  );
  assert.ok(
    'message' in (await store.binanceIndicators.exposure(btc, 169, 'near')),
  );
  const result = await store.binanceIndicators.exposure(btc, 180, 'near');
  assert.ok('snapshot' in result);
  assert.equal(result.snapshot.call, 2);
  assert.equal(result.snapshot.put, -1);
  assert.equal(result.snapshot.currency, 'USDT');
  assert.ok(
    'message' in (await store.binanceIndicators.exposure(btc, 180, 'both')),
  );
});

test('Binance proxy is optional and accepts supported proxy URLs without exposing credentials on errors', () => {
  assert.equal(config.binanceProxyUrl, undefined);
  assert.doesNotThrow(() =>
    parseConfig({
      ...config,
      binanceEnabled: false,
      binanceProxyUrl: 'unused',
    }),
  );
  for (const url of [
    '',
    'http://proxy:7890',
    'https://user:p%40ss@proxy:443',
    'socks5://127.0.0.1:1080',
    'socks5h://[::1]:1080/',
  ]) {
    assert.equal(
      parseConfig({ ...config, binanceProxyUrl: ' ' + url + ' ' })
        .binanceProxyUrl,
      url,
    );
  }
  for (const url of [
    'ftp://proxy',
    'proxy:7890',
    'http:///proxy',
    'http://proxy:65536',
    'http://proxy:0',
    'socks5h://proxy/path',
    'https://user:private@proxy?token=private',
  ]) {
    assert.throws(
      () => parseConfig({ ...config, binanceProxyUrl: url }),
      (error: Error) =>
        error.message.includes('binanceProxyUrl') &&
        !error.message.includes('private'),
    );
  }
});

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
    const writer = randomUUID();
    assert.ok(await state.acquireLease('binance', writer));
    for (let attempt = 0; attempt < 2; attempt++)
      await store.write('binance', [], [], [], writer, [], [minute], [frame]);
    await store.write(
      'binance',
      [],
      [],
      [],
      writer,
      [],
      [{ ...minute, through: 122, lastId: 8, buys: [0.1] }],
    );
    const saved = await store.binanceIndicators.seeds([btc, eth], 100);
    assert.deepEqual(saved.tradeMinutes[btc], minute);
    assert.equal(saved.optionTimes[btc], frame.time);
    const footprint = await app.request('/footprint?symbol=' + btc, {
      method: 'POST',
      body: JSON.stringify({ duration: 60, starts: [120, 180] }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(footprint.status, 200);
    assert.deepEqual((await footprint.json()).bars, [
      {
        time: 120,
        levels: [{ price: 100, buy: 0.25, sell: 0.125, unknown: 0 }],
      },
    ]);
    const exposure = await app.request('/gex?symbol=' + btc + '&asOf=180');
    assert.equal(exposure.status, 200);
    assert.equal((await exposure.json()).snapshot.call, 2);
    const latest = Math.floor(Date.now() / 60000) * 60 - 600;
    const five = Array.from({ length: 5 }, (_, i) => ({
      ...minute,
      symbol: eth,
      time: latest + i * 60,
      through: latest + (i + 1) * 60,
      lastId: 20 + i,
    }));
    await store.write('binance', [], [], [], writer, [], five, [
      { ...frame, symbol: eth },
    ]);
    const combined = await store.binanceIndicators.footprint(
      eth,
      [latest],
      300,
      latest + 300,
    );
    assert.deepEqual(combined.bars[0]?.levels, [
      { price: 100, buy: 1.25, sell: 0.625, unknown: 0 },
    ]);
    const coverage = await store.binanceIndicators.seeds([eth], 100);
    assert.deepEqual(
      coverage.tradeHistory[eth].complete.sort((a, b) => a - b),
      five.map((r) => r.time),
    );
    assert.equal(
      (await (await app.request('/gex?symbol=' + eth + '&asOf=180')).json())
        .snapshot.put,
      -1,
    );
    await state.releaseLease('binance', writer);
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
