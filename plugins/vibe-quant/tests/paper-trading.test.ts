import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import { DataSource } from 'typeorm';
import type { PluginContext, PluginHttpEnv } from '@app/plugin-sdk/server';
import { RequestContext } from '@mastra/core/request-context';
import { noopObserve } from '@mastra/core/tools';
import { createQuantMastra } from '../mastra/index.js';
import type { QuantDependencies } from '../mastra/tools/context.js';
import type { PaperMarket } from '../server/paper-trading/orders.js';
import {
  availablePaperCash,
  defaultPaperSettings,
  defaultCryptoSettings,
  executionPrice,
  paperCloseLots,
  paperFee,
  paperFutureProduct,
  paperLedger,
  paperPnl,
  type PaperFill,
} from '../paper-trading.js';
import type { Bar, Quote, OrderBook, Instrument } from '../shared.js';
import { paperTradeMarkers } from '../web/trade-markers.js';
import { paperMark } from '../server/paper-trading/marks.js';
import {
  PaperAccountSelection1796515200000,
  PaperAccounts1796428800000,
  PaperTrading1796256000000,
  PaperCryptoQuantities1796515201000,
} from '../server/paper-trading/migration.js';
import {
  messages,
  registrations,
  PaperStrategies1796342400000,
  PaperFillEvents1796428801000,
} from '../server/paper-strategies/migration.js';
import { paperTradingRoutes } from '../server/paper-trading/routes.js';

const future = 'CFFEX.IM2612',
  option = 'CFFEX.MO2612-P-7000',
  stock = 'SSE.600000';
const now = Date.parse('2026-12-03T10:00:00+08:00') / 1000;
test('percentage fees round half a cent up on each fill', () => {
  assert.equal(paperFee({ mode: 'percent', value: 50 }, 2.01), 1.01);
});
test('paper picker resolves the same exchange product from continuous and dated futures', () => {
  assert.equal(paperFutureProduct('KQ.m@CFFEX.IM'), 'CFFEX.IM');
  assert.equal(paperFutureProduct(future), 'CFFEX.IM');
  assert.equal(paperFutureProduct('CZCE.SR701'), 'CZCE.SR');
  assert.equal(paperFutureProduct('KQ.i@SHFE.rb'), 'SHFE.RB');
  assert.equal(paperFutureProduct(stock), undefined);
  assert.equal(paperFutureProduct(option), undefined);
});
function quote(symbol: string, last: number, time: number): Quote {
  return {
    symbol,
    last,
    time,
    preClose: null,
    open: null,
    high: null,
    low: null,
    volume: null,
    amount: null,
    openInterest: null,
    bid: null,
    ask: null,
    underlying: '',
  };
}
test('quote freshness and TDX depth use exchange-local trading dates', () => {
  const quoted = quote(stock, 12, now);
  const mark = paperMark('tqsdk', quoted, undefined, now);
  assert.equal(executionPrice(mark, 'long', false, now), 12);
  assert.equal(executionPrice(mark, 'long', true, now + 91), null);
  assert.equal(
    executionPrice(
      paperMark('tqsdk', { ...quoted, time: now + 9 }, undefined, now),
      'short',
      true,
      now,
    ),
    null,
  );
  const daily = { ...quoted, time: now - 10 * 3600 };
  const book = {
    symbol: stock,
    receivedAt: now,
    bidPrices: [11.9],
    askPrices: [12.1],
  } as OrderBook;
  const tdx = paperMark('tdx', daily, book, now);
  assert.equal(executionPrice(tdx, 'long', true, now), 11.9);
  assert.equal(executionPrice(tdx, 'long', false, now), 12.1);
  assert.equal(executionPrice(tdx, 'long', false, now, 2, 0.01), 12.12);
  assert.equal(executionPrice(tdx, 'long', true, now, 2, 0.01), 11.88);
  assert.equal(executionPrice(tdx, 'short', false, now, 2, 0.01), 11.88);
  assert.equal(executionPrice(tdx, 'short', true, now, 2, 0.01), 12.12);
  assert.equal(executionPrice(tdx, 'short', false, now, 2), null);
  assert.equal(executionPrice(tdx, 'long', true, now, 100, 1), null);
  for (const invalid of [
    paperMark('tdx', daily, undefined, now),
    paperMark('tdx', { ...daily, time: daily.time - 86400 }, book, now),
    paperMark('tdx', daily, { ...book, receivedAt: now + 7200 }, now + 7200),
  ]) {
    assert.equal(executionPrice(invalid, 'long', false, now), null);
  }
});
test('partial closes use the entry lot and retain the original return basis', () => {
  const fill: PaperFill = {
    id: 'short',
    entryId: null,
    engine: 'tqsdk',
    symbol: future,
    name: future,
    kind: 'future',
    side: 'short',
    quantity: 3,
    multiplier: 200,
    price: 7000,
    entryPrice: 7000,
    time: now,
    quoteTime: now,
  };
  const second = {
    ...fill,
    id: 'next month',
    symbol: 'CFFEX.IM2701',
    price: 7200,
    entryPrice: 7200,
    quantity: 1,
  };
  const close = {
    ...fill,
    id: 'partial',
    entryId: fill.id,
    quantity: 1,
    price: 6980,
  };
  const { positions, realized, basis } = paperLedger([fill, second, close]);
  assert.equal(realized, 4000);
  assert.equal(basis, (3 * 7000 + 7200) * 200);
  assert.deepEqual(
    positions.map((p) => [p.entry.symbol, p.remaining]),
    [
      [future, 2],
      [second.symbol, 1],
    ],
  );
  assert.equal(paperPnl(fill, 2, 7010), -4000);
  const closed = paperLedger([
    fill,
    { ...second, symbol: fill.symbol },
    close,
    { ...close, id: 'final', quantity: 2, price: 7010 },
    {
      ...second,
      symbol: fill.symbol,
      id: 'other-close',
      entryId: second.id,
      price: 7180,
    },
  ]);
  assert.deepEqual(closed.positions, []);
  assert.equal(closed.realizedByEntry.get(fill.id), 0);
  assert.equal(closed.realizedByEntry.get(second.id), 4000);
});
test('paper markers use execution quotes, preserve each fill and omit missing candles', () => {
  const symbol = 'CFFEX.MO2612-P-7000';
  const first: PaperFill = {
    id: 'first',
    entryId: null,
    symbol,
    engine: 'tqsdk',
    name: symbol,
    kind: 'option',
    side: 'long',
    price: 200,
    entryPrice: 200,
    multiplier: 100,
    quantity: 1,
    quoteTime: 605,
    time: 665,
  };
  const second = { ...first, id: 'second', quoteTime: 620, price: 100 };
  const exit = {
    ...first,
    id: 'sale',
    entryId: first.id,
    quantity: 2,
    quoteTime: 780,
    price: 300,
  };
  const bars: Bar[] = [600, 660, 780].map((time) => ({
    symbol,
    duration: 60,
    time,
    open: 200,
    high: 300,
    low: 100,
    close: 200,
    volume: 10,
  }));
  const fills = [
    first,
    second,
    exit,
    { ...first, id: 'different', symbol: 'CFFEX.MO2612-P-7100' },
    ...[599, 720, 840].map((quoteTime) => ({ ...first, quoteTime })),
  ];
  const marks = paperTradeMarkers(fills, bars, 60, 0.2);
  assert.deepEqual(
    marks.map((m) => [m.id, m.time, m.shape, m.text]),
    [
      ['paper:first', 660, 'arrowUp', '模拟入场 200.0 × 1手'],
      ['paper:second', 660, 'arrowUp', '模拟入场 100.0 × 1手'],
      ['paper:sale', 840, 'arrowDown', '模拟离场 300.0 × 2手'],
    ],
  );
  const shorts = [first, exit].map((fill): PaperFill => ({
    ...fill,
    kind: 'future',
    side: 'short',
  }));
  assert.deepEqual(
    paperTradeMarkers(shorts, bars, 60, 1).map((m) => m.shape),
    ['arrowDown', 'arrowUp'],
  );
  assert.deepEqual(paperTradeMarkers([exit], bars.slice(0, 2), 60, 1), []);
});

const dbUrl = process.env.QUANT_PAPER_TEST_DATABASE_URL;
test('option positions average the remaining lots and match a sale in opening sequence', () => {
  const first: PaperFill = {
    id: 'first',
    entryId: null,
    symbol: option,
    name: option,
    engine: 'tqsdk',
    kind: 'option',
    side: 'long',
    price: 200,
    entryPrice: 200,
    multiplier: 100,
    quantity: 1,
    time: now,
    quoteTime: now,
  };
  const second = { ...first, id: 'second', price: 100, entryPrice: 100 };
  const entries = [first, second];
  const [held] = paperLedger(entries).positions;
  assert.equal(held.remaining, 2);
  assert.equal(held.cost.entryPrice, 150);
  assert.equal(paperPnl(held.cost, 2, 300), 30_000);
  assert.equal(paperCloseLots(held, 1)?.cost.entryPrice, 200);
  assert.equal(paperCloseLots(held, 2)?.cost.entryPrice, 150);
  for (const qty of [0, -1, 0.5, 3])
    assert.equal(paperCloseLots(held, qty), undefined);

  const sale = { ...first, id: 'close', entryId: first.id, price: 300 };
  const partial = paperLedger([...entries, sale]);
  assert.equal(partial.realized, 10_000);
  assert.equal(partial.positions[0].remaining, 1);
  assert.equal(partial.positions[0].cost.entryPrice, 100);
  assert.equal(paperPnl(partial.positions[0].cost, 1, 300), 20_000);
  const net = paperLedger([
    { ...first, quantity: 2, fee: 8 },
    { ...second, quantity: 2, fee: 6 },
    {
      ...sale,
      quantity: 3,
      fee: 9,
      allocations: [
        { entryId: first.id, quantity: 2 },
        { entryId: second.id, quantity: 1 },
      ],
    },
  ]);
  assert.equal(net.realizedByEntry.get(first.id), 20_000 - 8 - 6);
  assert.equal(net.realizedByEntry.get(second.id), 20_000 - 3 - 3);
  assert.equal(net.realizedByClose.get(sale.id), 39_980);
  assert.equal(net.fees, 23);
  assert.equal(availablePaperCash(100_000, net), 100_000 + 39_980 - 10_000 - 3);
  // Historical single-lot sales can reference a newer opening fill.
  assert.equal(
    paperLedger([
      ...entries,
      { ...sale, entryId: second.id, entryPrice: second.price },
    ]).positions[0].cost.entryPrice,
    200,
  );
  const weighted = paperLedger([first, { ...second, quantity: 3 }])
    .positions[0];
  assert.equal(weighted.cost.entryPrice, 125);
  assert.deepEqual(
    paperCloseLots(weighted, 3)?.lots.map((lot) => lot.remaining),
    [1, 2],
  );
  assert.equal(
    paperLedger([
      ...entries,
      { ...first, id: 'other', symbol: 'CFFEX.MO2612-P-7100' },
    ]).positions.length,
    2,
  );
});
test(
  'group ownership, concurrent partial closes, T+1 and contract-specific accounting',
  { skip: !dbUrl },
  async (t) => {
    const schema = 'paper_' + randomUUID().replaceAll('-', '');
    const admin = new DataSource({ type: 'postgres', url: dbUrl });
    await admin.initialize();
    await admin.query('CREATE SCHEMA ' + schema);
    const db = new DataSource({
      type: 'postgres',
      url: dbUrl,
      extra: { options: '-c search_path=' + schema },
    });
    try {
      await db.initialize();
      await db.query(
        'CREATE TABLE users(id text primary key, role text, banned boolean)',
      );
      await db.query("INSERT INTO users(id) VALUES ('alice'),('bob')");
      const runner = db.createQueryRunner();
      const legacyId = randomUUID();
      try {
        await new PaperTrading1796256000000().up(runner);
        await runner.query(
          "INSERT INTO plugin_vibe_quant_paper_groups(id,user_id,name) VALUES($1,'alice','legacy')",
          [legacyId],
        );
        await new PaperAccounts1796428800000().up(runner);
        await new PaperStrategies1796342400000().up(runner);
        await new PaperFillEvents1796428801000().up(runner);
        await new PaperCryptoQuantities1796515201000().up(runner);
        await new PaperAccountSelection1796515200000().up(runner);
      } finally {
        await runner.release();
      }
      const contracts = new Map<string, readonly [Instrument['kind'], number]>([
        [future, ['future', 200]],
        [option, ['option', 100]],
        [stock, ['stock', 1]],
        ['KQ.m@CFFEX.IM', ['continuous', 1]],
        ['SSE.000852', ['stock', 1]],
      ] as const);
      const prices = new Map<string, number>([
        [future, 7000],
        [option, 100],
        [stock, 12],
      ]);
      let age = 0;
      const market: PaperMarket = {
        config: { engine: 'tqsdk' },
        state: {
          async instrument(_engine, symbol) {
            const spec = contracts.get(symbol);
            return spec
              ? ({
                  symbol,
                  name: symbol,
                  kind: spec[0],
                  volumeMultiple: spec[1],
                  priceTick: 0.2,
                  expired: false,
                } as Instrument)
              : undefined;
          },
        },
        store: {
          table: (name) => name,
          async rows() {
            return [];
          },
          async quotes(_engine, symbols) {
            return symbols.map((s) =>
              quote(s, prices.get(s) ?? 1, Date.now() / 1000 - age),
            );
          },
          async orderBooks() {
            return [];
          },
        },
      };
      const routes = paperTradingRoutes(db, () => market);
      const app = new Hono<PluginHttpEnv>();
      app.use('*', async (c, next) => {
        c.set('userId', c.req.header('user') ?? 'alice');
        await next();
      });
      app.route('/', routes);
      function req(path: string, body?: unknown, owner = 'alice') {
        return app.request(path, {
          method: body ? 'POST' : 'GET',
          headers: { 'content-type': 'application/json', user: owner },
          body: body ? JSON.stringify(body) : undefined,
        });
      }
      const accounts = await (await req('/groups')).json();
      assert.deepEqual(accounts.groups, [
        { id: legacyId, name: 'legacy', settings: defaultPaperSettings },
      ]);
      await t.test(
        'manual tools scope orders and net P&L to the selected account',
        async (t) => {
          const context = {
            database: db,
            assertEnabled: async () => {},
          } as PluginContext;
          let binanceSubscriptions: QuantDependencies['binanceSubscriptions'];
          const get = () =>
            ({
              paperMarket: market,
              binanceSubscriptions,
            }) as QuantDependencies;
          const registered = createQuantMastra(context, get).tools;
          const tool = async (id: string) => {
            const definition = registered.find(
              (item) => item.id === 'plugin_vibe_quant_' + id,
            );
            assert.ok(definition);
            return (await definition.getTools())[0];
          };
          const order = await tool('paper_order');
          const positions = await tool('paper_positions');
          const call = (
            tool: typeof order,
            input: object,
            owner = 'alice',
            abortSignal?: AbortSignal,
          ) => {
            const requestContext = new RequestContext();
            requestContext.set('userId', owner);
            assert.ok('execute' in tool && tool.execute);
            return tool.execute(input, {
              requestContext,
              abortSignal,
              observe: noopObserve,
            });
          };
          assert.equal((await call(positions, {})).group_id, legacyId);
          const account = await (
            await req('/groups', {
              name: 'tools',
              settings: {
                ...defaultPaperSettings,
                entryFee: { mode: 'fixed', value: 6 },
                exitFee: { mode: 'fixed', value: 2 },
              },
            })
          ).json();
          const buy = {
            action: 'buy',
            group_id: account.id,
            symbol: option,
            quantity: 2,
            order_id: randomUUID(),
          };
          assert.equal(
            (await call(order, buy, 'bob')).error,
            'PAPER_GROUP_MISSING',
          );
          assert.equal(
            (await call(positions, { group_id: account.id }, 'bob')).error,
            'PAPER_GROUP_MISSING',
          );
          const [a, b] = await Promise.all([
            call(order, buy),
            call(order, buy),
          ]);
          assert.deepEqual(a, b);
          assert.equal(a.fill.id, buy.order_id);
          assert.equal(
            (await call(order, { ...buy, quantity: 1 })).error,
            'PAPER_ORDER_CONFLICT',
          );
          prices.set(option, 110);
          const snapshot = await call(positions, {});
          assert.equal(snapshot.group_id, account.id);
          assert.equal(snapshot.positions.length, 1);
          assert.equal(snapshot.positions[0].unrealized_pnl, 1994);
          assert.equal(snapshot.positions[0].entry_id, buy.order_id);
          assert.equal(snapshot.positions[0].return_pct, (1994 / 20000) * 100);
          const close = {
            action: 'close',
            group_id: account.id,
            entry_id: buy.order_id,
          };
          assert.equal(
            (await call(order, { ...close, group_id: legacyId })).error,
            'PAPER_POSITION_CHANGED',
          );
          const partial = await call(order, { ...close, quantity: 1 });
          assert.equal(partial.fill.quantity, 1);
          assert.equal(
            (await call(order, { ...close, order_id: partial.fill.id })).error,
            'PAPER_ORDER_CONFLICT',
          );
          age = 600;
          const unpriced = await call(positions, {});
          assert.equal(unpriced.realized_pnl, 995);
          assert.equal(unpriced.unrealized_pnl, null);
          assert.equal(unpriced.equity, null);
          assert.equal(
            (await call(order, close)).error,
            'PAPER_QUOTE_UNAVAILABLE',
          );
          age = 0;
          const final = { ...close, order_id: randomUUID() };
          assert.equal((await call(order, final)).fill.quantity, 1);
          assert.equal((await call(order, final)).fill.id, final.order_id);
          const flat = await call(positions, {});
          assert.deepEqual(flat.positions, []);
          assert.equal(flat.total_pnl, 1990);
          assert.equal(flat.equity, defaultPaperSettings.initialCapital + 1990);
          assert.equal(flat.available_cash, flat.equity);
          assert.equal(flat.fees, 10);
          const select = (id: string, user: string, suffix = '') =>
            app.request('/groups/' + id + '/selection' + suffix, {
              method: 'PUT',
              headers: { user },
            });
          assert.equal((await select(legacyId, 'bob')).status, 404);
          assert.equal(
            (await (await select(legacyId, 'alice', '?initial=true')).json())
              .id,
            account.id,
          );
          assert.equal((await select(legacyId, 'alice')).status, 200);
          assert.equal((await call(positions, {})).group_id, legacyId);
          assert.equal(
            (await call(positions, { group_id: account.id })).total_pnl,
            1990,
          );
          assert.equal(
            (await call(order, buy, 'alice', AbortSignal.abort())).message,
            '用户中止了操作',
          );
          prices.set(option, 100);
          await t.test(
            'Binance spot and perpetual HTTP and agent orders share market-specific fees and collateral',
            async () => {
              market.config.binanceEnabled = true;
              const spot = 'BINANCE.BTCUSDT',
                perp = spot + '-PERP';
              const domesticInstrument = market.state.instrument;
              const domesticQuotes = market.store.quotes;
              market.state.instrument = async (engine, symbol) =>
                engine === 'binance'
                  ? ({
                      symbol,
                      kind: 'crypto',
                      priceTick: 0.1,
                      expired: false,
                      cryptoRules: {
                        min: 0.001,
                        max: 100,
                        step: 0.001,
                        minNotional: symbol === spot ? 50 : 90,
                      },
                    } as Instrument)
                  : domesticInstrument(engine, symbol);
              market.store.quotes = async (engine, symbols) =>
                engine === 'binance'
                  ? symbols.map((symbol) => ({
                      ...quote(symbol, 20000, Date.now() / 1000 - age),
                      ask: 20001,
                      bid: 19999,
                    }))
                  : domesticQuotes(engine, symbols);
              const crypto = await (
                await req('/groups', {
                  name: 'Binance',
                  settings: {
                    ...defaultCryptoSettings,
                    initialCapital: 100,
                    leverage: 5,
                  },
                })
              ).json();
              const url = '/groups/' + crypto.id + '/orders';
              const payload = {
                id: randomUUID(),
                symbol: spot,
                engine: 'binance',
                side: 'long',
                quantity: 0.003,
              };
              const opened = await (await req(url, payload)).json();
              assert.deepEqual(
                [opened.quantity, opened.price, opened.fee],
                [0.003, 20001, 0.060003],
              );
              assert.equal(
                (await call(positions, { group_id: crypto.id })).available_cash,
                39.936997,
              );
              const tryOrder = async (change: object) =>
                (
                  await (
                    await req(url, { ...payload, id: randomUUID(), ...change })
                  ).json()
                ).code;
              assert.equal(
                await tryOrder({ side: 'short' }),
                'PAPER_INVALID_ORDER',
              );
              assert.equal(
                await tryOrder({ leverage: 2 }),
                'PAPER_INVALID_ORDER',
              );
              assert.equal(
                await tryOrder({ quantity: 0.0015 }),
                'PAPER_INVALID_ORDER',
              );
              assert.equal(
                await tryOrder({ quantity: 0.001 }),
                'PAPER_NOTIONAL_LIMIT',
              );
              assert.equal(
                await tryOrder({ symbol: stock, engine: 'tqsdk' }),
                'PAPER_ACCOUNT_TYPE_MISMATCH',
              );
              assert.equal(
                (
                  await call(order, {
                    action: 'buy',
                    symbol: spot,
                    group_id: legacyId,
                    quantity: 0.001,
                  })
                ).error,
                'PAPER_ACCOUNT_TYPE_MISMATCH',
              );
              const shortOrder = {
                group_id: crypto.id,
                action: 'short',
                symbol: perp,
                quantity: 0.005,
                leverage: 10,
                order_id: randomUUID(),
              };
              const short = (await call(order, shortOrder)).fill;
              assert.deepEqual(
                [short.side, short.price, short.leverage, short.fee],
                ['short', 19999, 10, 0.0499975],
              );
              assert.equal((await call(order, shortOrder)).fill.id, short.id);
              assert.equal(
                (await call(order, { ...shortOrder, leverage: 2 })).error,
                'PAPER_ORDER_CONFLICT',
              );
              const held = await call(positions, { group_id: crypto.id });
              assert.equal(held.currency, 'USDT');
              assert.equal(held.available_cash, 29.8874995);
              const edited = await app.request('/groups/' + crypto.id, {
                method: 'PATCH',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  entryFee: { mode: 'percent', value: 0.08 },
                  exitFee: { mode: 'percent', value: 0.09 },
                  slippageTicks: 2,
                  perpetualFeePct: 0.04,
                  leverage: 3,
                }),
              });
              assert.equal(edited.status, 200);
              assert.equal(
                (await edited.json()).settings.accountType,
                'crypto',
              );
              const exit = await call(order, {
                group_id: crypto.id,
                action: 'close',
                entry_id: short.id,
                quantity: 0.002,
              });
              assert.deepEqual(
                [
                  exit.fill.side,
                  exit.fill.price,
                  exit.fill.leverage,
                  exit.fill.fee,
                ],
                ['short', 20001.2, 10, 0.01600096],
              );
              assert.equal(
                (
                  await call(order, {
                    group_id: crypto.id,
                    action: 'close',
                    entry_id: short.id,
                  })
                ).fill.quantity,
                0.003,
              );
              assert.equal(
                (
                  await call(order, {
                    group_id: crypto.id,
                    action: 'close',
                    entry_id: opened.id,
                  })
                ).fill.price,
                19998.8,
              );
              age = 180;
              assert.equal(await tryOrder({}), 'PAPER_QUOTE_UNAVAILABLE');
              let released = '';
              let retained = '';
              binanceSubscriptions = {
                async retain(_owner, id, symbols) {
                  assert.deepEqual(symbols, [perp]);
                  retained = id;
                  age = 0;
                  return true;
                },
                async release(_owner, id) {
                  released = id;
                },
              };
              const cold = await call(order, {
                ...shortOrder,
                leverage: undefined,
                order_id: randomUUID(),
              });
              assert.equal(cold.fill.leverage, 3);
              assert.ok(retained);
              assert.equal(released, retained);
              assert.ok(
                (
                  await call(order, {
                    group_id: crypto.id,
                    action: 'close',
                    entry_id: cold.fill.id,
                  })
                ).fill.id,
              );
              binanceSubscriptions = undefined;
              assert.deepEqual(
                (await call(positions, { group_id: crypto.id })).positions,
                [],
              );
              market.state.instrument = domesticInstrument;
              market.store.quotes = domesticQuotes;
            },
          );
        },
      );
      const settings = {
        initialCapital: 10_023,
        entryFee: { mode: 'fixed', value: 3 },
        exitFee: { mode: 'percent', value: 0.1 },
        slippageTicks: 1,
      };
      for (const invalid of [
        { initialCapital: 0 },
        { slippageTicks: -1 },
        { entryFee: { mode: 'percent', value: -1 } },
      ]) {
        assert.equal(
          (
            await req('/groups', {
              name: 'invalid',
              settings: { ...settings, ...invalid },
            })
          ).status,
          400,
        );
      }
      const funded = await (
        await req('/groups', { name: 'funded', settings })
      ).json();
      assert.deepEqual(funded.settings, settings);
      const orderPath = '/groups/' + funded.id + '/orders';
      const buy = {
        id: randomUUID(),
        engine: 'tqsdk',
        symbol: option,
        side: 'long',
        quantity: 1,
      };
      const competing = await Promise.all(
        [buy, { ...buy, id: randomUUID() }].map((input) =>
          req(orderPath, input),
        ),
      );
      assert.deepEqual(competing.map((r) => r.status).sort(), [200, 409]);
      assert.equal(
        (await competing.find((r) => !r.ok)!.json()).code,
        'PAPER_INSUFFICIENT_FUNDS',
      );
      const bought = await competing.find((r) => r.ok)!.json();
      assert.deepEqual([bought.price, bought.fee], [100.2, 3]);
      assert.deepEqual(
        await (await req(orderPath, { ...buy, id: bought.id })).json(),
        bought,
      );
      prices.set(option, 110);
      const sold = await (
        await req(orderPath, { ...buy, entryId: bought.id, id: randomUUID() })
      ).json();
      assert.deepEqual([sold.price, sold.fee], [109.8, 10.98]);
      const trades = await (await req('/groups/' + funded.id)).json();
      assert.equal(
        availablePaperCash(settings.initialCapital, paperLedger(trades)),
        10_969.02,
      );
      prices.set(option, 100);
      const group = (await (
        await req('/groups', { name: 'Stocks & futures' })
      ).json()) as { id: string };
      assert.equal(
        (await req('/groups', { name: 'Stocks & futures' })).status,
        409,
      );
      assert.equal(
        (await req('/groups/' + group.id, undefined, 'bob')).status,
        404,
      );
      const other = (await (
        await req('/groups', { name: 'Second' })
      ).json()) as { id: string };
      const path = '/groups/' + group.id;
      const open = {
        id: randomUUID(),
        engine: 'tqsdk',
        symbol: future,
        side: 'short',
        quantity: 3,
      };
      assert.equal(
        (await req('/groups/' + randomUUID() + '/orders', open)).status,
        404,
      );
      assert.equal((await req(path + '/orders', open, 'bob')).status, 404);
      const opens = await Promise.all([
        req(path + '/orders', open),
        req(path + '/orders', open),
      ]);
      assert.deepEqual(
        opens.map((r) => r.status),
        [200, 200],
      );
      assert.equal(
        (await req(path + '/orders', { ...open, quantity: 4 })).status,
        409,
      );
      prices.set(future, 6990);
      const close = { ...open, entryId: open.id, quantity: 2 };
      assert.equal(
        (
          await req('/groups/' + other.id + '/orders', {
            ...close,
            id: randomUUID(),
          })
        ).status,
        409,
      );
      const closes = await Promise.all([
        req(path + '/orders', { ...close, id: randomUUID() }),
        req(path + '/orders', { ...close, id: randomUUID() }),
      ]);
      assert.deepEqual(closes.map((r) => r.status).sort(), [200, 409]);
      let ledger = paperLedger((await (await req(path)).json()) as PaperFill[]);
      assert.equal(ledger.realized, 4000);
      assert.equal(ledger.positions[0].remaining, 1);
      assert.equal(ledger.basis, 4200000);
      assert.equal(paperPnl(ledger.positions[0].entry, 1, 6990), 2000);
      assert.equal(
        (
          await req(path + '/orders', {
            ...close,
            id: randomUUID(),
            quantity: 1,
          })
        ).status,
        200,
      );
      const equity = {
        ...open,
        id: randomUUID(),
        symbol: stock,
        side: 'long',
        quantity: 100,
      };
      assert.equal(
        (await req(path + '/orders', { ...equity, side: 'short' })).status,
        409,
      );
      assert.equal(
        (await req(path + '/orders', { ...equity, quantity: 99 })).status,
        409,
      );
      assert.equal((await req(path + '/orders', equity)).status, 200);
      const sell = { ...equity, id: randomUUID(), entryId: equity.id };
      assert.equal(
        ((await (await req(path + '/orders', sell)).json()) as { code: string })
          .code,
        'PAPER_STOCK_T1',
      );
      await db.query(
        "UPDATE plugin_vibe_quant_paper_fills SET details=jsonb_set(details,'{time}',to_jsonb((details->>'time')::float8-86400)) WHERE id=$1",
        [equity.id],
      );
      prices.set(stock, 13);
      assert.equal((await req(path + '/orders', sell)).status, 200);
      const put = {
        ...open,
        id: randomUUID(),
        symbol: option,
        side: 'long',
        quantity: 2,
      };
      assert.equal((await req(path + '/orders', put)).status, 200);
      prices.set(option, 120);
      assert.equal(
        (
          await req(path + '/orders', {
            ...put,
            id: randomUUID(),
            entryId: put.id,
          })
        ).status,
        200,
      );
      age = 600;
      assert.equal(
        (await req(path + '/orders', { ...put, id: randomUUID() })).status,
        409,
      );
      assert.equal(
        (
          await req(path + '/orders', {
            ...open,
            id: randomUUID(),
            symbol: 'KQ.m@CFFEX.IM',
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await req(path + '/orders', {
            ...equity,
            id: randomUUID(),
            symbol: 'SSE.000852',
          })
        ).status,
        409,
      );
      ledger = paperLedger((await (await req(path)).json()) as PaperFill[]);
      assert.deepEqual(ledger.positions, []);
      assert.equal(ledger.realized, 10100);
      assert.deepEqual(await (await req('/groups/' + other.id)).json(), []);
      const fifoPath = '/groups/' + other.id;
      const buyPair = async () => {
        const bought: PaperFill[] = [];
        for (const price of [200, 100]) {
          prices.set(option, price);
          const res = await req(fifoPath + '/orders', {
            ...put,
            id: randomUUID(),
            quantity: 1,
          });
          assert.equal(res.status, 200);
          bought.push((await res.json()) as PaperFill);
        }
        prices.set(option, 300);
        return bought;
      };
      const readFifo = async () =>
        (await (await req(fifoPath)).json()) as PaperFill[];
      age = 0;
      const [first, second] = await buyPair();
      const sellBoth = {
        ...put,
        id: randomUUID(),
        entryId: first.id,
        quantity: 2,
      };
      assert.equal(
        (
          await req(fifoPath + '/orders', {
            ...sellBoth,
            entryId: second.id,
            quantity: 1,
          })
        ).status,
        409,
      );
      assert.equal(
        (await req(fifoPath + '/orders', { ...sellBoth, quantity: 3 })).status,
        409,
      );
      const sales = await Promise.all(
        [0, 1].map(() => req(fifoPath + '/orders', sellBoth)),
      );
      for (const res of sales) {
        assert.equal(res.status, 200);
        const fill = (await res.json()) as PaperFill;
        assert.equal(fill.entryPrice, 150);
        assert.deepEqual(
          fill.allocations,
          [first, second].map((f) => ({ entryId: f.id, quantity: 1 })),
        );
      }
      const afterBoth = await readFifo();
      assert.equal(afterBoth.length, 3);
      const finished = paperLedger(afterBoth);
      assert.deepEqual(finished.positions, []);
      assert.equal(finished.realized, 30_000);
      assert.equal(finished.realizedByEntry.get(first.id), 10_000);
      assert.equal(finished.realizedByEntry.get(second.id), 20_000);

      const pair = await buyPair();
      for (const [index, entry] of pair.entries()) {
        const sellOne = {
          ...put,
          entryId: entry.id,
          id: randomUUID(),
          quantity: 1,
        };
        const attempts = await Promise.all(
          [sellOne, { ...sellOne, id: randomUUID() }].map((order) =>
            req(fifoPath + '/orders', order),
          ),
        );
        assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409]);
        const fill = (await attempts.find((r) => r.ok)!.json()) as PaperFill;
        assert.equal(fill.entryPrice, entry.price);
        const result = paperLedger(await readFifo());
        assert.equal(result.realized, index === 0 ? 40_000 : 60_000);
        assert.deepEqual(
          result.positions.map((p) => [p.remaining, p.cost.entryPrice]),
          index === 0 ? [[1, 100]] : [],
        );
      }
      await t.test(
        'edit future execution costs, clear one ledger, then delete the account and its strategies',
        async () => {
          const accountPath = '/groups/' + funded.id;
          const updatedCosts = {
            entryFee: { mode: 'percent', value: 1 },
            exitFee: { mode: 'fixed', value: 8 },
            slippageTicks: 2,
          };
          const patch = (body: unknown, user = 'alice') =>
            app.request(accountPath, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json', user },
              body: JSON.stringify(body),
            });
          const remove = (suffix = '', user = 'alice') =>
            app.request(accountPath + suffix, {
              method: 'DELETE',
              headers: { user },
            });
          assert.equal((await patch(updatedCosts, 'bob')).status, 404);
          assert.equal((await remove('/fills', 'bob')).status, 404);
          assert.equal((await remove('', 'bob')).status, 404);
          for (const invalid of [
            { ...updatedCosts, initialCapital: 500 },
            { ...updatedCosts, slippageTicks: -1 },
            { ...updatedCosts, exitFee: { mode: 'percent', value: 101 } },
          ])
            assert.equal((await patch(invalid)).status, 400);
          const edited = await (await patch(updatedCosts)).json();
          assert.deepEqual(edited, {
            ...funded,
            settings: { ...settings, ...updatedCosts },
          });
          assert.deepEqual(await (await req(accountPath)).json(), trades);
          prices.set(option, 80);
          const newBuy = () => req(orderPath, { ...buy, id: randomUUID() });
          const entry = await (await newBuy()).json();
          assert.deepEqual([entry.price, entry.fee], [80.4, 80.4]);
          const exit = await (
            await req(orderPath, {
              ...buy,
              entryId: entry.id,
              id: randomUUID(),
            })
          ).json();
          assert.deepEqual([exit.price, exit.fee], [79.6, 8]);
          assert.equal((await newBuy()).status, 200);
          const strategyId = randomUUID();
          await db.query(
            `INSERT INTO ${registrations} (id,group_id,name,description,source,spec,engine,thread_id,starts_at)
          VALUES ($1,$2,'active','test','', '{}','tqsdk','thread',now())`,
            [strategyId, funded.id],
          );
          await db.query(
            `INSERT INTO ${messages}(id,strategy_id,prompt,fill_sequence)
          SELECT $1,$2,'fill',sequence FROM plugin_vibe_quant_paper_fills WHERE group_id=$3 AND id=$4`,
            [randomUUID(), strategyId, funded.id, entry.id],
          );
          await db.query(
            `INSERT INTO ${messages}(id,strategy_id,prompt) VALUES ($1,$2,'signal')`,
            [randomUUID(), strategyId],
          );
          const unaffected = await readFifo();
          assert.equal((await remove('/fills')).status, 200);
          assert.equal((await remove('/fills')).status, 200);
          const cleared = await (await req(accountPath)).json();
          assert.deepEqual(cleared, []);
          assert.equal(
            availablePaperCash(
              edited.settings.initialCapital,
              paperLedger(cleared),
            ),
            settings.initialCapital,
          );
          assert.deepEqual(
            (await (await req('/groups')).json()).groups.find(
              (g: { id: string }) => g.id === funded.id,
            ),
            edited,
          );
          assert.deepEqual(
            await db.query(
              `SELECT prompt FROM ${messages} WHERE strategy_id=$1`,
              [strategyId],
            ),
            [{ prompt: 'signal' }],
          );
          assert.equal((await newBuy()).status, 200);
          const deleted = await remove();
          assert.equal(deleted.status, 200);
          assert.ok(
            !(await deleted.json()).groups.some(
              (g: { id: string }) => g.id === funded.id,
            ),
          );
          assert.equal((await req(accountPath)).status, 404);
          assert.equal((await newBuy()).status, 404);
          assert.equal((await remove()).status, 404);
          assert.deepEqual(
            await db.query(`SELECT id FROM ${registrations} WHERE id=$1`, [
              strategyId,
            ]),
            [],
          );
          assert.deepEqual(
            await db.query(`SELECT id FROM ${messages} WHERE strategy_id=$1`, [
              strategyId,
            ]),
            [],
          );
          assert.deepEqual(await readFifo(), unaffected);
          assert.equal(
            (await req('/groups', { name: funded.name })).status,
            201,
          );
        },
      );
    } finally {
      if (db.isInitialized) await db.destroy();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.destroy();
    }
  },
);
