import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { PluginContext, PluginHttpEnv } from '@app/plugin-sdk/server';
import { strategyRoutes } from '../server/strategies/routes.js';
import {
  parseBacktestConfig,
  StrategyError,
} from '../server/strategies/schema.js';
import { collectSnapshot } from '../server/strategies/snapshot.js';
import { strategyDataRoutes } from '../server/sdk/routes.js';
import { historicalInstrument } from '../server/symbols.js';
import { TradeCalendar } from '../server/trades/calendar.js';
import { midnight } from '../server/trades/types.js';
import type { MarketStore } from '../server/clickhouse.js';
import type { StateStore } from '../server/state-store.js';

const start = 1792373400;
const main = 'KQ.m@CFFEX.IM';
const contract = 'CFFEX.IM2611';
const bar = {
  symbol: main,
  duration: 60,
  time: start,
  open: 100,
  close: 101,
  low: 99,
  high: 102,
  volume: 20,
};
function fixture(native = false, withTrades = true, signal = main) {
  const runId = randomUUID();
  const reads: unknown[][] = [];
  const app = new Hono<PluginHttpEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', c.req.header('x-user') ?? 'alice');
    await next();
  });
  app.route(
    '/strategies',
    strategyRoutes(
      {} as PluginContext,
      () =>
        ({
          run: async (owner: string, id: string) => {
            if (owner !== 'alice' || id !== runId)
              throw new StrategyError('NOT_FOUND', 404);
            return {
              id,
              engine: 'tqsdk',
              config: {
                symbol: signal,
                start,
                end: start + 300,
                backtest_engine: native ? 'tqsdk' : 'builtin',
              },
            };
          },
          artifact: async (_id: string, type: string) => ({
            text: JSON.stringify(
              type === 'dataset'
                ? {
                    instruments: [{ symbol: main, price_tick: 0.2 }],
                    events: [0, 60, 120].map((offset) => ({
                      type: 'bar',
                      payload: {
                        ...bar,
                        time: start + offset,
                        trading_day: '2026-10-19',
                      },
                    })),
                  }
                : {
                    trades: withTrades
                      ? [
                          {
                            id: 't1',
                            symbol: contract,
                            entry_time: start,
                            exit_time: start + 60,
                          },
                        ]
                      : [],
                    fills: [],
                    orders: [],
                    equity_curve: [],
                  },
            ),
          }),
        }) as never,
      () => {
        if (native)
          throw new Error('Frozen backtests must not read current market data');
        return {
          config: { basisSpotReferences: 'CFFEX.IM=SSE.CUSTOM' },
          store: {
            barsAround: async (...args: unknown[]) => {
              reads.push(args);
              return { bars: [{ ...bar, symbol: args[1] }], targetTime: start };
            },
            bars: async (...args: unknown[]) => {
              reads.push(args);
              return [bar];
            },
          },
          state: { instrument: async () => ({ priceTick: 0.2 }) },
          trades: {
            readDay: async (symbol: string) => {
              reads.push([symbol]);
              return { trades: [], isFinal: true };
            },
          },
        } as never;
      },
    ),
  );
  return { app, reads, base: `/strategies/runs/${runId}` };
}

test('the run chart is available without trades and shares the normal market reader', async () => {
  const { app, reads, base } = fixture(false, false);
  const response = await app.request(`${base}/bars?around=${start}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    bars: [bar],
    targetTime: start,
    priceTick: 0.2,
  });
  assert.deepEqual(reads, [['tqsdk', main, 60, start]]);
  assert.equal(
    (await app.request(`${base}/bars?after=${start}&limit=20`)).status,
    200,
  );
  assert.deepEqual(reads[1], [
    'tqsdk',
    main,
    60,
    { after: start, before: undefined, limit: 20 },
  ]);
});

test('near run charts return the configured spot pair even without a selected fill', async () => {
  for (const [product, spot] of [
    ['IM', 'SSE.CUSTOM'],
    ['IH', 'SSE.000016'],
    ['IF', 'SSE.000300'],
  ]) {
    const symbol = 'NEAR@CFFEX.' + product;
    const { app, base, reads } = fixture(false, false, symbol);
    const response = await app.request(`${base}/bars?around=${start}`);
    assert.equal(response.status, 200);
    const window = await response.json();
    assert.equal(window.basisSpot, spot);
    assert.equal(window.bars[0].symbol, symbol);
    assert.deepEqual(reads, [['tqsdk', symbol, 60, start]]);
  }
});

test('SDK continuous price history reads archived near prices only for supported products', async () => {
  const api = strategyDataRoutes(
    () =>
      ({
        config: { engine: 'tqsdk' },
        state: {
          instrument: async (_: string, s: string) => historicalInstrument(s),
        },
        store: {
          bars: async (
            _: string,
            s: string,
            _period: number,
            query: { rebuildTicks: boolean },
          ) => {
            assert.equal(query.rebuildTicks, false);
            return [{ ...bar, symbol: s }];
          },
        },
      }) as never,
  );
  for (const product of ['IM', 'IF', 'IH', 'IC']) {
    const symbol = 'NEAR@CFFEX.' + product;
    const response = await api.request(
      `/history?symbol=${symbol}&duration=60&after=${start - 1}&before=${start + 60}&execution_model=continuous_price`,
    );
    assert.equal(response.status, product === 'IC' ? 400 : 200);
    if (response.ok)
      assert.equal((await response.json()).bars[0].symbol, symbol);
  }
});

test('near snapshots roll after delayed delivery and preserve archived contract prices', async () => {
  const delivery = midnight('2026-06-22');
  const next = midnight('2026-06-23');
  const calendar = async () =>
    new TradeCalendar(['2026-06-18', '2026-06-22', '2026-06-23', '2026-06-24']);
  const signal = new AbortController().signal;
  for (const product of ['IM', 'IH', 'IF']) {
    const family = 'CFFEX.' + product;
    const symbol = 'NEAR@' + family;
    const current = family + '2606',
      following = family + '2607';
    const points = parseBacktestConfig({
      version_id: randomUUID(),
      symbol,
      benchmark_symbol: symbol,
      start: midnight('2026-06-20'),
      end: next + 572 * 60,
      duration: 60,
      execution_model: 'points',
      parameters: {},
      slippage_ticks: 1,
    });
    const actual = parseBacktestConfig({
      ...points,
      execution_model: 'actual_contract',
    });
    const minutes = [delivery + 570 * 60, next + 570 * 60, next + 571 * 60].map(
      (time) => ({ ...bar, symbol, time }),
    );
    const rows = [
      ...minutes,
      { ...minutes[1], symbol: following, close: 102 },
      { ...minutes[1], symbol: current },
      { ...minutes[0], symbol: following },
    ];
    const state = {
      instrument: async (_: string, s: string) =>
        s === symbol
          ? {
              ...historicalInstrument(s),
              underlying: family + '2701',
              priceTick: 0.2,
              volumeMultiple: product === 'IM' ? 200 : 300,
            }
          : undefined,
    } as StateStore;
    const store = {
      bars: async (
        _: string,
        s: string,
        duration: number,
        { after, before }: { after: number; before: number },
      ) =>
        rows.filter(
          (row) =>
            row.symbol === s &&
            row.duration === duration &&
            row.time > after &&
            row.time < before,
        ),
    } as MarketStore;
    const snapshot = await collectSnapshot(
      store,
      state,
      'tqsdk',
      actual,
      signal,
      false,
      calendar,
    );
    assert.deepEqual(snapshot.mappings[symbol], [
      { time: delivery, underlying: current },
      { time: next, underlying: following },
    ]);
    assert.equal(snapshot.instruments[current].priceTick, 0.2);
    assert.equal(snapshot.near_execution_minutes, 2);
    assert.deepEqual(
      snapshot.bars.filter((row) => row.symbol === current),
      [{ ...minutes[0], symbol: current }],
    );
    assert.deepEqual(
      snapshot.bars.filter((row) => row.symbol === following),
      [rows[3], { ...minutes[2], symbol: following }],
    );
    assert.deepEqual(
      snapshot.bars.filter((row) => row.symbol === symbol),
      minutes,
    );
    const unavailable = async () => {
      throw new Error('offline');
    };
    await assert.rejects(
      collectSnapshot(
        store,
        state,
        'tqsdk',
        actual,
        signal,
        false,
        unavailable,
      ),
      /2026-06-22/,
    );
    for (const config of [
      points,
      parseBacktestConfig({ ...points, execution_model: 'continuous_price' }),
    ]) {
      const direct = await collectSnapshot(
        store,
        state,
        'tqsdk',
        config,
        signal,
        false,
        unavailable,
      );
      assert.deepEqual(direct.mappings, {});
      assert.deepEqual(direct.bars, minutes);
    }
    assert.throws(
      () => parseBacktestConfig({ ...actual, backtest_engine: 'tqsdk' }),
      /TQ_ACTUAL_FUTURES_ONLY/,
    );
  }
});

test('run chart and volume profile authorize the owner and only recorded contracts', async () => {
  const { app, reads, base } = fixture();
  for (const suffix of [
    `bars?around=${start}`,
    `volume-profile?from=${start}&to=${start + 300}&range=5m`,
  ]) {
    const count = reads.length;
    assert.equal(
      (await app.request(`${base}/${suffix}`, { headers: { 'x-user': 'bob' } }))
        .status,
      404,
    );
    assert.equal(
      (await app.request(`${base}/${suffix}&symbol=CFFEX.IM9999`)).status,
      404,
    );
    assert.equal(reads.length, count);
    const response = await app.request(`${base}/${suffix}&symbol=${contract}`);
    assert.equal(response.status, 200);
  }
  assert.deepEqual(reads, [['tqsdk', contract, 60, start], [contract]]);
  assert.equal(
    (await app.request(`${base}/bars?around=${start}&before=${start + 60}`))
      .status,
    400,
  );
});

test('the native run chart reads and pages frozen candles even with no transactions', async () => {
  const { app, base } = fixture(true, false);
  const response = await app.request(`${base}/bars?around=${start}`);
  assert.equal(response.status, 200);
  const window = await response.json();
  assert.equal(window.priceTick, 0.2);
  assert.equal(window.targetTime, start);
  assert.deepEqual(
    window.bars.map((item: { time: number }) => item.time),
    [start, start + 60, start + 120],
  );
  const page = await app.request(`${base}/bars?after=${start + 60}&limit=1`);
  assert.deepEqual(
    (await page.json()).map((item: { time: number }) => item.time),
    [start + 120],
  );
  assert.equal(
    (await app.request(`${base}/bars?symbol=${contract}`)).status,
    404,
  );
});
