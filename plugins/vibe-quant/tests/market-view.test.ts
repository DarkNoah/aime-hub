import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import type { Instrument, SyncStatus } from '../shared.js';
import { MarketStore } from '../server/clickhouse.js';
import { parseConfig } from '../server/config.js';
import { marketViewRoutes } from '../server/market-view.js';
import { StrategySubscriptions } from '../server/sdk/subscriptions.js';
import { StateStore } from '../server/state-store.js';
import { MonitorStore } from '../server/signals/store.js';
import { TradeService } from '../server/trades/service.js';
import { DAY, midnight, type TradeDay } from '../server/trades/types.js';
import type { ContractSpan } from '../server/contract-spans.js';
import { readVolumeProfile } from '../server/volume-profile.js';

test('IM daily profile survives the Friday close and gaps in older history', async () => {
  const friday = midnight('2026-12-04');
  const first = friday + 9 * 3600 + 29 * 60;
  const close = friday + 15 * 3600;
  const snapshot: TradeDay = {
    symbol: 'CFFEX.IM2612',
    date: '2026-12-04',
    source: 'tdx-exhq-history',
    sourceSymbol: 'IM2612',
    market: 47,
    isFinal: true,
    fetchedAt: friday + DAY,
    trades: [first, close].map((time) => ({
      time,
      price: 6500,
      size: 3,
      side: 'buy',
      precision: 'second',
      direction: 1,
      openInterestChange: 0,
      nature: 0,
      natureName: '',
    })),
  };
  const run = {
    underlying: snapshot.symbol,
    from: friday - 10 * DAY,
    to: close - 0.036,
  };
  const request = {
    from: friday,
    to: friday + DAY,
    range: '1d' as const,
    rowSize: 30,
    valueAreaVolume: 70,
  };
  const reader = {
    async readDay(symbol: string, date: string) {
      if (date !== snapshot.date || symbol !== snapshot.symbol)
        throw new Error('Missing day');
      return snapshot;
    },
  };
  const read = async (
    spans: ContractSpan[],
    from = friday,
    symbol = 'KQ.m@CFFEX.IM',
  ) => {
    const store = {
      table: () => 'quotes',
      rows: async () => spans,
    } as unknown as MarketStore;
    return (
      await readVolumeProfile(
        store,
        'tqsdk',
        symbol,
        { ...request, from },
        reader,
      )
    ).segments;
  };
  const expected = await read([], friday, snapshot.symbol);
  assert.equal(expected[0].profile.total, 6);
  assert.deepEqual(await read([run]), expected);
  assert.deepEqual(await read([run], friday - 7 * DAY), expected);
  assert.deepEqual(await read([{ ...run, to: close - 2 }]), []);
  assert.deepEqual(await read([{ ...run, from: first + 2 }]), []);
  for (const underlying of ['', 'CFFEX.IM2701']) {
    const change = { from: close - 1800, to: close - 60, underlying };
    assert.deepEqual(
      await read([
        { ...run, to: change.from - 1 },
        change,
        { ...run, from: change.to + 1 },
      ]),
      [],
    );
  }
  snapshot.isFinal = false;
  snapshot.fetchedAt = close - 60;
  assert.deepEqual(await read([run]), []);
});

test(
  'real ClickHouse: standalone chart links retain live symbols temporarily and open stored contracts without a favorite',
  {
    skip: process.env.QUANT_INTEGRATION !== '1',
  },
  async (t) => {
    const config = parseConfig({
      engine: 'tqsdk',
      tqUser: 'fixture',
      tqPassword: 'fixture',
      clickhouseUrl: 'http://127.0.0.1:18124',
      clickhouseUser: 'test',
      clickhousePassword: 'test-only-local',
      clickhouseDatabase: `quant_view_${randomUUID().replaceAll('-', '')}`,
      maxSubscriptions: 1,
      flushSeconds: 1,
      pollSeconds: 5,
      historyBars: 100,
      beforeOpenMinutes: 5,
      afterCloseMinutes: 10,
    });
    const state = new StateStore(config);
    const store = new MarketStore(config);
    const subscriptions = new StrategySubscriptions(config);
    await state.request(`CREATE DATABASE ${config.clickhouseDatabase}`);
    t.after(() => state.request(`DROP DATABASE ${config.clickhouseDatabase}`));
    await state.initialize();
    await store.initialize();
    const status: SyncStatus = {
      engine: 'tqsdk',
      state: 'idle',
      message: '',
      updatedAt: null,
      lastWriteAt: null,
      lastReceivedAt: null,
      clickhouseReadOnly: false,
      subscriptions: 0,
      active: 0,
      catalogCount: 0,
      beforeOpenMinutes: 5,
      afterCloseMinutes: 10,
    };
    const app = new Hono<PluginHttpEnv>();
    app.use('*', async (c, next) => {
      c.set('userId', c.req.header('x-owner') ?? 'viewer');
      await next();
    });
    app.route(
      '/',
      marketViewRoutes(() => ({
        config,
        state,
        store,
        subscriptions,
        products: { liveTargets: async () => new Map([[other.symbol, 0]]) },
        monitors: new MonitorStore(config, 'fixture'),
        trades: new TradeService(config),
        status: () => status,
      })),
    );
    const show = (id: string, symbol: string, owner = 'viewer') =>
      app.request(`/market-view/${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-owner': owner },
        body: JSON.stringify({ symbol }),
      });
    const close = (id: string, symbol: string, owner = 'viewer') =>
      app.request(`/market-view/${id}?symbol=${symbol}`, {
        method: 'DELETE',
        headers: { 'x-owner': owner },
      });
    const live: Instrument = {
      symbol: 'CFFEX.IM2612',
      name: '中证1000期货',
      kind: 'future',
      exchange: 'CFFEX',
      product: 'IM',
      expired: false,
      priceTick: 0.2,
      underlying: '',
    };
    const other = { ...live, symbol: 'CFFEX.IM2701' };
    const previous = 'CFFEX.IM2610';
    await state.saveCatalog('tqsdk', [live, other]);
    const start = 1700010000;
    await store.write(
      'tqsdk',
      [
        {
          symbol: live.symbol,
          time: start,
          last: 106,
          preClose: 100,
          open: 105,
          high: 107,
          low: 100,
          volume: 13,
          openInterest: 51,
          amount: 11,
          bid: 105,
          ask: 106,
          underlying: '',
        },
      ],
      [previous, other.symbol].map((symbol) => ({
        symbol,
        duration: 86400,
        time: start,
        open: 103,
        high: 104,
        low: 102,
        close: 104,
        volume: 5,
      })),
    );
    const liveId = randomUUID();
    assert.equal((await (await show(liveId, live.symbol)).json()).mode, 'live');
    assert.deepEqual(await state.subscriptions('tqsdk'), [live.symbol]);
    assert.deepEqual(await state.watchlist('viewer', 'tqsdk'), []);
    assert.deepEqual(
      (await (await app.request('/snapshot')).json()).quotes,
      [],
    );
    assert.equal(
      (await (await app.request(`/snapshot?symbol=${live.symbol}`)).json())
        .quotes[0].last,
      106,
    );
    assert.equal(
      (await app.request('/snapshot?symbol=TEST.MISSING')).status,
      404,
    );
    const limitId = randomUUID();
    const limited = await (await show(limitId, other.symbol)).json();
    assert.equal(limited.mode, 'limit');
    const paperId = randomUUID();
    const paper = await app.request('/market-view/' + paperId, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbol: other.symbol, purpose: 'paper' }),
    });
    assert.equal((await paper.json()).mode, 'live');
    assert.deepEqual(await state.subscriptionPlan('tqsdk'), {
      symbols: [live.symbol],
      paper: [],
    });
    assert.deepEqual(limited.availableDurations, [86400]);
    const history = await (await show(randomUUID(), previous)).json();
    assert.equal(history.mode, 'history');
    assert.deepEqual(history.availableDurations, [86400]);
    const bars = await (
      await app.request(`/bars?symbol=${previous}&duration=86400`)
    ).json();
    assert.equal(bars[0].close, 104);
    assert.equal((await app.request('/bars?symbol=TEST.MISSING')).status, 404);
    assert.deepEqual(await state.subscriptions('tqsdk'), [live.symbol]);
    await close(liveId, live.symbol, 'someone-else');
    assert.deepEqual(await state.subscriptions('tqsdk'), [live.symbol]);
    await close(liveId, live.symbol);
    assert.deepEqual(await state.subscriptions('tqsdk'), []);
    // An HTTP renewal that was already in flight at close cannot reacquire it.
    await show(liveId, live.symbol);
    assert.deepEqual(await state.subscriptions('tqsdk'), []);
    assert.equal(
      (await (await show(limitId, other.symbol)).json()).mode,
      'live',
    );
    const earlyClose = randomUUID();
    await close(earlyClose, other.symbol);
    assert.equal(
      await subscriptions.retainView('viewer', earlyClose, other.symbol),
      false,
    );
    assert.deepEqual(await state.watchlist('viewer', 'tqsdk'), []);
    const near = 'NEAR@CFFEX.IM';
    await store.write(
      'tqsdk',
      [],
      [
        {
          symbol: near,
          time: 1797816600,
          duration: 60,
          open: 100,
          high: 102,
          low: 99,
          close: 101,
          volume: 10,
        },
      ],
    );
    assert.equal(await state.setWatch('viewer', near, false, 'add'), 'ok');
    const snapshot = async (owner = 'viewer') =>
      (
        await app.request('/snapshot?symbol=' + encodeURIComponent(near), {
          headers: { 'x-owner': owner },
        })
      ).json();
    assert.equal((await snapshot()).selectedNear.historyOnly, true);
    await state.saveCatalog('tqsdk', [
      { ...live, symbol: near, kind: 'continuous', underlying: live.symbol },
    ]);
    const current = (await snapshot()).selectedNear;
    assert.equal(current.historyOnly, undefined);
    assert.equal(current.enabled, false);
    assert.equal(current.underlying, live.symbol);
    assert.equal((await snapshot('someone-else')).selectedNear, undefined);
  },
);
