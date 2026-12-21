import { demoExchangeFixture } from './demo-exchange-fixture.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BinanceDemo } from '../server/paper-trading/binance-demo.js';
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
  executionPrice,
  paperCloseLots,
  paperFee,
  paperFutureProduct,
  paperLedger,
  paperPnl,
  type PaperFill,
  type PaperMark,
  type PaperRecordsPage,
} from '../paper-trading.js';
import type { Bar, Quote, OrderBook, Instrument } from '../shared.js';
import {
  paperTradeMarkers,
  selectPaperChartFills,
} from '../web/trade-markers.js';
import { withOptionUnderlyings } from '../server/paper-trading/instruments.js';
import { paperMark } from '../server/paper-trading/marks.js';
import {
  PaperAccountSelection1796515200000,
  PaperAccounts1796428800000,
  PaperTrading1796256000000,
  PaperRecordPages1796515203000,
  PaperWebhooks1796774400000,
  PaperWebhookActions1797811200000,
  BinanceDemoOrders1796515202000,
  PaperCryptoQuantities1796515201000,
} from '../server/paper-trading/migration.js';
import {
  messages,
  registrations,
  PaperStrategies1796342400000,
  PaperFillEvents1796428801000,
} from '../server/paper-strategies/migration.js';
import { paperTradingRoutes } from '../server/paper-trading/routes.js';
import { paperTradeRecords } from '../server/paper-trading/records.js';
import {
  executeMonitorOrders,
  monitorOptionQuote,
  type MonitorQuotes,
} from '../server/signals/paper-orders.js';
import type { StoredMonitor } from '../server/signals/store.js';

const future = 'CFFEX.IM2612',
  option = 'CFFEX.MO2612-P-7000',
  stock = 'SSE.600000';
const now = Date.parse('2026-12-03T10:00:00+08:00') / 1000;
test('perpetual market opening minimum uses the fresh mark price and rounds up to a whole lot', async () => {
  const symbol = 'BINANCE.BTCUSDT-PERP';
  let price = '0.1',
    time = Date.now();
  const api = new BinanceDemo(async (url) => {
    assert.equal(url.origin, 'https://demo-fapi.binance.com');
    assert.equal(url.pathname, '/fapi/v1/premiumIndex');
    assert.equal(url.searchParams.get('symbol'), 'BTCUSDT');
    return {
      status: 200,
      text: JSON.stringify({ symbol: 'BTCUSDT', markPrice: price, time }),
    };
  });
  const minimum = (minNotional: number, step: number, min = step) =>
    api.perpetualOpening(symbol, { step, min, max: 1000, minNotional });
  assert.equal((await minimum(0.07, 0.1)).minQuantity, 0.7);
  price = '0.09999999';
  assert.equal((await minimum(0.07, 0.1)).minQuantity, 0.8);
  assert.equal((await minimum(0, 0.05, 0.12)).minQuantity, 0.12);
  assert.equal((await minimum(0.016, 0.05, 0.12)).minQuantity, 0.17);
  price = '40000';
  assert.equal((await minimum(100, 0.001)).minQuantity, 0.003);
  time -= 60000;
  await assert.rejects(minimum(100, 0.001), /DEMO_MARK_PRICE_UNAVAILABLE/);
  time = Date.now();
  price = '0';
  await assert.rejects(minimum(100, 0.001), /DEMO_MARK_PRICE_UNAVAILABLE/);
});
test('a terminal partially filled Demo order reconciles across overlapping trade pages', async () => {
  const time = Date.now();
  const orderId = '9007199254741001';
  const id = 9007199254740999n;
  const trades = Array.from({ length: 1001 }, (_, i) => ({
    id: String(id + BigInt(i)),
    orderId,
    qty: '0.001',
    quoteQty: '10',
    price: '10000',
    commission: '0.000001',
    commissionAsset: 'BNB',
    time,
  }));
  const api = new BinanceDemo(async (url) => {
    assert.equal(url.pathname, '/api/v3/myTrades');
    if (url.searchParams.has('fromId'))
      assert.equal(url.searchParams.get('fromId'), String(id + 1000n));
    return {
      status: 200,
      text: JSON.stringify(
        url.searchParams.has('fromId')
          ? trades.slice(1000)
          : trades.slice(0, 1000),
      ),
    };
  });
  const result = await api.receipt(
    { apiKey: 'fixture', apiSecret: 'fixture' },
    {
      symbol: 'BINANCE.BTCUSDT',
      name: 'Bitcoin',
      side: 'long',
      quantity: 2,
      entryId: null,
    },
    'demo-order',
    {
      orderId,
      symbol: 'BTCUSDT',
      clientOrderId: 'demo-order',
      status: 'EXPIRED',
      executedQty: '1.001',
    },
    new Date(time),
  );
  assert.equal(result?.exchangeOrderId, orderId);
  assert.equal(result?.quantity, 1.001);
  assert.ok(Math.abs(result!.price - 10000) < 1e-8);
  assert.equal(result?.commissions[0].asset, 'BNB');
  assert.ok(Math.abs(result!.commissions[0].amount - 0.001001) < 1e-12);
});

test('percentage fees round half a cent up on each fill', () => {
  assert.equal(paperFee({ mode: 'percent', value: 50 }, 2.01), 1.01);
});
test('paper picker resolves the same exchange product from continuous and dated futures', () => {
  assert.equal(paperFutureProduct('KQ.m@CFFEX.IM'), 'CFFEX.IM');
  assert.equal(paperFutureProduct('NEAR@CFFEX.IM'), 'CFFEX.IM');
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
  const scoped = (rows: PaperFill[]) =>
    selectPaperChartFills(rows, symbol, 'tqsdk');
  const marks = paperTradeMarkers(scoped(fills), bars, 60, 0.2);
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
    paperTradeMarkers(scoped(shorts), bars, 60, 1).map((m) => m.shape),
    ['arrowDown', 'arrowUp'],
  );
  assert.deepEqual(
    paperTradeMarkers(scoped([exit]), bars.slice(0, 2), 60, 1),
    [],
  );
});

test('paper contract fills appear on their own and underlying charts at the execution price', () => {
  const entry: PaperFill = {
    id: 'put',
    symbol: option,
    name: option,
    kind: 'option',
    engine: 'tqsdk',
    price: 125.6,
    entryPrice: 125.6,
    quantity: 1,
    multiplier: 100,
    side: 'long',
    entryId: null,
    quoteTime: 605,
    time: 699,
  };
  const btc = 'BINANCE.BTCUSDT';
  const fills: PaperFill[] = [
    entry,
    { ...entry, id: 'sale', entryId: entry.id, quoteTime: 665 },
    { ...entry, id: 'call', symbol: 'CFFEX.MO2701-C-7100' },
    { ...entry, id: 'future', kind: 'future', symbol: future },
    { ...entry, id: 'io', symbol: 'CFFEX.IO2612-C-4100' },
    { ...entry, id: 'copper', symbol: 'SHFE.cu2612P82000' },
    {
      ...entry,
      id: 'btc',
      kind: 'crypto',
      engine: 'binance',
      symbol: btc,
      quantity: 0.2,
    },
    {
      ...entry,
      id: 'perp',
      kind: 'crypto',
      engine: 'binance',
      symbol: btc + '-PERP',
      quantity: 0.01,
      price: 96234.125,
    },
  ];
  const ids = (symbol: string, engine: PaperFill['engine'] = 'tqsdk') =>
    selectPaperChartFills(fills, symbol, engine).fills.map((fill) => fill.id);
  assert.deepEqual(ids(future), ['put', 'sale', 'future']);
  assert.deepEqual(ids('KQ.m@CFFEX.IM'), ['put', 'sale', 'call', 'future']);
  assert.deepEqual(ids('NEAR@CFFEX.IM'), ['put', 'sale', 'call', 'future']);
  assert.deepEqual(ids('CFFEX.IM2701'), ['call']);
  assert.deepEqual(ids('CFFEX.IF2612'), ['io']);
  assert.deepEqual(ids('CFFEX.IH2612'), []);
  assert.deepEqual(ids('SSE.000852', 'tdx'), ['put', 'sale', 'call']);
  assert.deepEqual(ids('KQ.m@SHFE.cu'), ['copper']);
  assert.deepEqual(ids('SHFE.cu2612'), ['copper']);
  assert.deepEqual(ids('SHFE.cu2701'), []);
  assert.deepEqual(ids(btc, 'binance'), ['btc', 'perp']);
  assert.deepEqual(ids(btc + '-PERP', 'binance'), ['perp']);
  assert.deepEqual(ids('BINANCE.ETHUSDT', 'binance'), []);
  assert.deepEqual(ids(btc, 'tdx'), []);
  const bars = (symbol: string): Bar[] =>
    [600, 660].map((time) => ({
      symbol,
      time,
      duration: 60,
      open: 7000,
      high: 7001,
      low: 6999,
      close: 7000,
      volume: 5,
    }));
  const options = selectPaperChartFills(fills.slice(0, 2), future, 'tqsdk');
  assert.deepEqual(
    paperTradeMarkers(options, bars(future), 60, 1).map((m) => [
      m.time,
      m.text,
    ]),
    [
      [660, '模拟入场 CFFEX.MO2612-P-7000 @ 125.6 × 1手'],
      [720, '模拟离场 CFFEX.MO2612-P-7000 @ 125.6 × 1手'],
    ],
  );
  assert.deepEqual(paperTradeMarkers(options, bars('CFFEX.IH2612'), 60, 1), []);
  const crypto = selectPaperChartFills(fills, btc, 'binance');
  assert.equal(
    paperTradeMarkers(crypto, bars(btc), 60, 0.1)[1].text,
    '模拟入场 BINANCE.BTCUSDT-PERP @ 96234.125 × 0.01BTC',
  );
});

test('historical numeric option fills share a catalog lookup for their ETF chart', async () => {
  const symbol = 'SSE.10090000',
    underlying = 'SSE.510050';
  const entry: PaperFill = {
    id: 'open',
    entryId: null,
    symbol,
    name: symbol,
    kind: 'option',
    engine: 'tqsdk',
    side: 'long',
    quantity: 1,
    multiplier: 10000,
    price: 0.0123,
    entryPrice: 0.0123,
    time: now,
    quoteTime: now,
  };
  const ledger = [entry, { ...entry, id: 'close', entryId: entry.id }];
  let lookups = 0;
  const store: Parameters<typeof withOptionUnderlyings>[0] = {
    table: (name) => name,
    rows: async <T>(_sql: string, params?: Record<string, string>) => {
      lookups++;
      assert.deepEqual(JSON.parse(params!.symbols), [symbol]);
      return [{ symbol, underlying }] as T[];
    },
  };
  const mapped = await withOptionUnderlyings(store, ledger);
  assert.deepEqual(
    selectPaperChartFills(mapped, underlying, 'tdx').fills,
    mapped,
  );
  assert.deepEqual(
    selectPaperChartFills(mapped, 'SSE.510300', 'tdx').fills,
    [],
  );
  assert.equal(await withOptionUnderlyings(store, mapped), mapped);
  assert.equal(lookups, 1);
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
  const fills = [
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
  ];
  const net = paperLedger(fills);
  const { records } = paperTradeRecords(fills);
  assert.deepEqual(
    records.map(({ fill, exits, realizedPnl }) => [
      fill.id,
      exits.map((e) => [e.id, e.quantity, e.fee]),
      realizedPnl,
    ]),
    [
      [first.id, [[sale.id, 2, 6]], 20_000 - 8 - 6],
      [second.id, [[sale.id, 1, 3]], 20_000 - 3 - 3],
    ],
  );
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
        await new BinanceDemoOrders1796515202000().up(runner);
        await new PaperAccountSelection1796515200000().up(runner);
        await new PaperRecordPages1796515203000().up(runner);
        await new PaperWebhooks1796774400000().up(runner);
        await new PaperWebhookActions1797811200000().up(runner);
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
          const get = () => ({ paperMarket: market }) as QuantDependencies;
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
            'Binance Demo manual and AI orders use exchange executions and reconcile lost replies once',
            async () => {
              market.config.binanceEnabled = true;
              const fx = demoExchangeFixture(db);
              market.demo = fx.broker;
              const settings = { accountType: 'crypto', leverage: 5 },
                spot = 'BINANCE.BTCUSDT',
                perp = spot + '-PERP';
              assert.equal(
                (await req('/groups', { name: 'Unbound', settings })).status,
                409,
              );
              const group = await (
                await req('/groups', {
                  name: 'Demo',
                  settings,
                  credentials: fx.credentials,
                })
              ).json();
              assert.equal(group.settings.execution, 'binance-demo');
              assert.ok(
                !JSON.stringify(await (await req('/groups')).json()).includes(
                  fx.credentials.apiKey,
                ),
              );
              assert.equal(
                (
                  await req('/groups', {
                    name: 'Duplicate',
                    settings,
                    credentials: fx.credentials,
                  })
                ).status,
                409,
              );
              const url = '/groups/' + group.id + '/orders';
              const orderBody = {
                id: randomUUID(),
                engine: 'binance',
                side: 'long',
                symbol: spot,
                quantity: 0.003,
              };
              fx.behavior.baseFee = true;
              const entry = await (await req(url, orderBody)).json();
              assert.equal(entry.exchangeOrderId, '100');
              assert.equal(entry.price, 20003);
              assert.deepEqual(entry.commissions, [
                { asset: 'BTC', amount: 0.000003 },
              ]);
              assert.equal(
                (await (await req(url, orderBody)).json()).id,
                entry.id,
              );
              assert.equal(fx.placed.size, 1);
              const held = await call(positions, { group_id: group.id });
              assert.equal(held.positions[0].quantity, 0.002997);
              assert.deepEqual(held.commissions, [
                { asset: 'BTC', amount: 0.000003 },
              ]);
              assert.equal(held.exchange.wallet.spot[0].free, '5000');
              assert.equal(held.exchange.wallet.futures.available, '3000');
              assert.equal(
                (
                  await req(url, {
                    ...orderBody,
                    id: randomUUID(),
                    side: 'short',
                  })
                ).status,
                409,
              );
              fx.behavior.baseFee = false;
              fx.behavior.loseReply = true;
              const short = {
                action: 'short',
                symbol: perp,
                quantity: 0.005,
                leverage: 7,
                group_id: group.id,
                order_id: randomUUID(),
              };
              const callsBefore = fx.requests.length;
              const marks = (await (
                await req('/marks', {
                  engine: 'binance',
                  symbols: [spot, perp],
                  openingSymbol: perp,
                })
              ).json()) as PaperMark[];
              assert.equal(
                marks.find((m) => m.symbol === perp)?.perpetualOpening
                  ?.minQuantity,
                0.003,
              );
              assert.equal(
                marks.find((m) => m.symbol === spot)?.perpetualOpening,
                undefined,
              );
              const small = await call(order, {
                ...short,
                order_id: randomUUID(),
                quantity: 0.002,
              });
              assert.equal(small.error, 'DEMO_MIN_OPEN_QUANTITY:0.003');
              assert.ok(
                !fx.requests
                  .slice(callsBefore)
                  .some((r) => r.method === 'POST'),
              );
              const waiting = await call(order, short);
              assert.equal(waiting.status, 'pending');
              assert.equal(
                (
                  await app.request('/groups/' + group.id + '/fills', {
                    method: 'DELETE',
                  })
                ).status,
                409,
              );
              await db.query(
                'UPDATE plugin_vibe_quant_demo_orders SET due=now() WHERE id=$1',
                [short.order_id],
              );
              const filled = await call(order, short);
              assert.equal(filled.fill.exchangeOrderId, '101');
              assert.equal(filled.fill.leverage, 7);
              assert.equal(fx.placed.size, 2);
              assert.ok(
                fx.requests.some(
                  (r) => r.path.endsWith('/order') && r.method === 'GET',
                ),
              );
              assert.ok(
                fx.requests.some(
                  (r) =>
                    r.path.endsWith('/leverage') &&
                    r.params.get('leverage') === '7',
                ),
              );
              const closed = await call(order, {
                group_id: group.id,
                action: 'close',
                entry_id: filled.fill.id,
              });
              assert.equal(closed.fill.quantity, 0.005);
              assert.ok(
                fx.requests.some(
                  (r) =>
                    r.params.get('reduceOnly') === 'true' &&
                    r.params.get('side') === 'BUY',
                ),
              );
              fx.behavior.reject = true;
              const refused = await call(order, {
                action: 'buy',
                group_id: group.id,
                symbol: spot,
                quantity: 0.001,
              });
              assert.equal(refused.error, 'DEMO_EXCHANGE_-1013');
              assert.equal(
                (await (await req('/groups/' + group.id)).json()).length,
                3,
              );
              // Simulate process death after committing "sent", before dispatching the POST.
              fx.behavior.reject = false;
              const missing = randomUUID();
              await db.query(
                `INSERT INTO plugin_vibe_quant_demo_orders(group_id,id,intent,request,state,created_at) VALUES($1,$2,$3,$3,'sent',now()-interval '5 minutes')`,
                [
                  group.id,
                  missing,
                  { symbol: spot, side: 'long', quantity: 0.001 },
                ],
              );
              for (let attempt = 0; attempt < 3; attempt++) {
                await db.query(
                  'UPDATE plugin_vibe_quant_demo_orders SET due=now() WHERE id=$1',
                  [missing],
                );
                await fx.broker.process();
              }
              const [absent] = await db.query(
                'SELECT state,reason FROM plugin_vibe_quant_demo_orders WHERE id=$1',
                [missing],
              );
              assert.deepEqual(absent, {
                state: 'rejected',
                reason: 'DEMO_ORDER_NOT_FOUND',
              });
              assert.equal(fx.placed.size, 3);
              fx.behavior.hedge = true;
              const hedge = await call(order, {
                ...short,
                order_id: randomUUID(),
              });
              assert.ok(hedge.fill.exchangeOrderId);
              const exit = await call(order, {
                action: 'close',
                group_id: group.id,
                entry_id: hedge.fill.id,
              });
              assert.ok(exit.fill.exchangeOrderId);
              const lastHedge = fx.requests
                .filter((r) => r.method === 'POST' && r.path.endsWith('/order'))
                .at(-1)!;
              assert.equal(lastHedge.params.get('positionSide'), 'SHORT');
              assert.equal(lastHedge.params.get('side'), 'BUY');
              assert.ok(!lastHedge.params.has('reduceOnly'));
              assert.equal(
                (await req('/groups/' + group.id + '/demo', undefined, 'bob'))
                  .status,
                404,
              );
              assert.ok(
                (await fx.broker.snapshot('alice', group.id)).orders.length,
              );
              const cleared = await app.request(
                '/groups/' + group.id + '/fills',
                { method: 'DELETE', headers: { user: 'alice' } },
              );
              assert.equal(cleared.status, 200);
              const afterClear = await fx.broker.snapshot('alice', group.id);
              assert.deepEqual(afterClear.orders, []);
              assert.equal(afterClear.wallet?.spot?.[0].free, '5000');
              assert.equal((await req(url, orderBody)).status, 409);
              assert.equal(fx.placed.size, 5);
              // Independent orders can queue behind an ambiguous acknowledgement.
              fx.behavior.loseReply = true;
              const first = { ...orderBody, id: randomUUID() },
                second = { ...orderBody, id: randomUUID() };
              assert.equal((await req(url, first)).status, 202);
              assert.equal((await req(url, second)).status, 202);
              assert.equal(fx.placed.size, 6);
              await db.query(
                'UPDATE plugin_vibe_quant_demo_orders SET due=now() WHERE id=$1',
                [first.id],
              );
              await fx.broker.process();
              assert.equal(
                (await (await req(url, second)).json()).exchangeOrderId,
                '106',
              );
              assert.equal(fx.placed.size, 7);
              // Closing more than one lot's confirmed net quantity is refused even while the first exit is pending.
              fx.behavior.loseReply = true;
              const partial = {
                ...orderBody,
                id: randomUUID(),
                quantity: 0.002,
                entryId: second.id,
              };
              assert.equal((await req(url, partial)).status, 202);
              assert.equal(
                (await req(url, { ...partial, id: randomUUID() })).status,
                409,
              );
              await db.query(
                'UPDATE plugin_vibe_quant_demo_orders SET due=now() WHERE id=$1',
                [partial.id],
              );
              await fx.broker.process();
              const quick = await req('/groups/' + group.id + '/close', {
                entryIds: [first.id, second.id],
              });
              assert.deepEqual(await quick.json(), [
                { entryId: first.id, status: 'closed' },
                { entryId: second.id, status: 'closed' },
              ]);
              assert.deepEqual(
                (await call(positions, { group_id: group.id })).positions,
                [],
              );
              const monitor = {
                id: randomUUID(),
                user_id: 'alice',
                engine: 'binance',
                config: { symbol: perp, paper_account_id: group.id },
              } as StoredMonitor;
              const execution = {
                id: 'fill-1',
                offset: 'open',
                side: 'short',
                quantity: 0.005,
                entry_signal: 'perp',
                entry_time: 10,
                observed: Date.now() / 1000,
                symbol: perp,
              };
              const follow = () =>
                executeMonitorOrders(
                  db,
                  market,
                  monitor,
                  '趋势',
                  [execution, { ...execution, id: 'trade-1', offset: 'close' }],
                  new AbortController().signal,
                );
              assert.equal(await follow(), undefined);
              assert.equal(await follow(), undefined);
              const history: PaperFill[] = await (
                await req('/groups/' + group.id)
              ).json();
              const automated = history.filter(
                (fill) => fill.monitor?.id === monitor.id,
              );
              assert.equal(automated.length, 2);
              assert.equal(automated[0].leverage, 5);
              assert.equal(automated[1].entryId, automated[0].id);
              assert.ok(
                automated.every(
                  (fill) => fill.exchangeOrderId && fill.quantity === 0.005,
                ),
              );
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
        'pages opening lots with their partial and shared exits across page boundaries',
        async () => {
          const account = await (
            await req('/groups', { name: 'Paged options' })
          ).json();
          const path = '/groups/' + account.id;
          const read = async (query = ''): Promise<PaperRecordsPage> => {
            const response = await req(path + '/records' + query);
            assert.equal(response.status, 200);
            return response.json();
          };
          const order = async (
            quantity: number,
            entryId?: string,
          ): Promise<PaperFill> => {
            const response = await req(path + '/orders', {
              ...put,
              quantity,
              entryId,
              id: randomUUID(),
            });
            assert.equal(response.status, 200);
            return response.json();
          };
          prices.set(option, 100);
          const entries: PaperFill[] = [];
          for (let i = 0; i < 22; i++) entries.push(await order(2));
          prices.set(option, 110);
          const partial = await order(1, entries[0].id);
          const first = await read();
          assert.deepEqual([first.page, first.pages, first.total], [1, 2, 22]);
          assert.deepEqual(
            first.records.map((r) => r.fill.id),
            entries
              .slice(2)
              .reverse()
              .map((f) => f.id),
          );
          assert.deepEqual(first.records[0].exits, []);
          assert.equal(first.records[0].realizedPnl, null);
          assert.equal(first.ledger.positions[0].remaining, 43);
          const older = await read('?page=2&through=22');
          assert.deepEqual(
            older.records.map((r) => r.fill.id),
            [entries[1].id, entries[0].id],
          );
          assert.equal(older.records[1].realizedPnl, 1000);
          assert.deepEqual(older.records[1].exits, [
            {
              id: partial.id,
              time: partial.time,
              price: 110,
              quantity: 1,
              fee: 0,
            },
          ]);
          assert.equal(older.ledger.positions[0].lots[0].remaining, 1);
          const nextClose = await order(2, entries[0].id);
          const added = await order(1);
          const refreshed = await read(
            '?page=2&through=22&orderId=' + nextClose.id,
          );
          assert.equal(refreshed.confirmedOrderId, nextClose.id);
          assert.deepEqual(
            refreshed.records.map((r) => r.fill.id),
            older.records.map((r) => r.fill.id),
          );
          assert.deepEqual(
            refreshed.records.map((r) => r.realizedPnl),
            [1000, 2000],
          );
          assert.deepEqual(
            refreshed.records.map((r) =>
              r.exits.map((e) => [e.id, e.quantity]),
            ),
            [
              [[nextClose.id, 1]],
              [
                [partial.id, 1],
                [nextClose.id, 1],
              ],
            ],
          );
          assert.equal(refreshed.ledger.positions[0].entry.id, entries[1].id);
          assert.equal(refreshed.ledger.positions[0].remaining, 42);
          const latest = await read();
          assert.equal(latest.total, 23);
          assert.equal(latest.records[0].fill.id, added.id);
          assert.equal(
            (await req(path + '/records', undefined, 'bob')).status,
            404,
          );
          assert.equal((await req(path + '/records?page=0')).status, 400);
          const quick = (entryIds: string[], owner = 'alice') =>
            req(path + '/close', { entryIds }, owner);
          assert.equal((await quick([])).status, 400);
          assert.equal((await quick([added.id], 'bob')).status, 404);
          const selected = entries[12];
          const concurrent = await Promise.all([
            quick([selected.id, selected.id]),
            quick([selected.id]),
          ]);
          const statuses = await Promise.all(
            concurrent.map(async (r) => (await r.json())[0].status),
          );
          assert.deepEqual(statuses.sort(), ['closed', 'failed']);
          const afterSingle = await read();
          assert.equal(afterSingle.ledger.positions[0].remaining, 40);
          assert.equal(afterSingle.ledger.positions[0].entry.id, entries[1].id);
          assert.equal(
            afterSingle.records.find((r) => r.fill.id === selected.id)?.exits[0]
              .quantity,
            2,
          );
          // Include lots from both pages, but exclude an option bought after the click.
          const allIds = afterSingle.ledger.positions.flatMap((p) =>
            p.lots.map((l) => l.entry.id),
          );
          const later = await order(1);
          const blocked = { ...equity, id: randomUUID() };
          assert.equal((await req(path + '/orders', blocked)).status, 200);
          const batch = await quick([...allIds, blocked.id]);
          assert.deepEqual(await batch.json(), [
            ...allIds.map((entryId) => ({ entryId, status: 'closed' })),
            { entryId: blocked.id, status: 'failed', code: 'PAPER_STOCK_T1' },
          ]);
          assert.deepEqual(
            (await read()).ledger.positions.map((p) => p.entry.id),
            [later.id, blocked.id],
          );
          age = 600;
          assert.deepEqual(await (await quick([later.id])).json(), [
            {
              entryId: later.id,
              status: 'failed',
              code: 'PAPER_QUOTE_UNAVAILABLE',
            },
          ]);
          age = 0;
          assert.equal(
            (await app.request(path + '/fills', { method: 'DELETE' })).status,
            200,
          );
          const cleared = await read(
            '?page=2&through=22&orderId=' + nextClose.id,
          );
          assert.deepEqual(
            [
              cleared.page,
              cleared.total,
              cleared.confirmedOrderId,
              cleared.records,
              cleared.ledger.positions,
            ],
            [1, 0, null, [], []],
          );
        },
      );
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
      await t.test(
        'market monitors isolate same-name and manual lots across retries and partial exits',
        async () => {
          const group = await (
            await req('/groups', {
              name: 'chart',
              settings: { ...defaultPaperSettings, slippageTicks: 1 },
            })
          ).json();
          const path = '/groups/' + group.id;
          const read = async (): Promise<PaperFill[]> =>
            (await req(path)).json();
          const row = {
            id: randomUUID(),
            engine: 'tqsdk',
            user_id: 'alice',
            config: { paper_account_id: group.id, symbol: 'KQ.m@CFFEX.IM' },
          } as StoredMonitor;
          const enter = {
            id: 'fill-1',
            symbol: option,
            entry_signal: 'same',
            entry_time: 100,
            observed: Date.now() / 1000,
            offset: 'open',
            side: 'long',
            quantity: 3,
          };
          const exit = {
            ...enter,
            id: 'trade-1',
            offset: 'close',
            quantity: 1,
          };
          const submit = (event: typeof enter, monitor = row) =>
            executeMonitorOrders(
              db,
              market,
              monitor,
              '同名策略',
              [event],
              new AbortController().signal,
            );
          const other = { ...row, id: randomUUID() };
          prices.set(option, 100);
          age = 0;
          assert.match(
            (await submit(enter, { ...row, user_id: 'bob' }))!,
            /无权访问/,
          );
          assert.match((await submit({ ...enter, observed: 1 }))!, /过期/);
          const disabled = {
            ...row,
            config: { ...row.config, paper_trading_enabled: false },
          };
          await submit(enter, disabled);
          await submit(enter, {
            ...row,
            config: { ...row.config, paper_trading_since: enter.observed + 1 },
          });
          await executeMonitorOrders(
            db,
            market,
            row,
            '同名策略',
            [enter],
            new AbortController().signal,
            async () => disabled,
          );
          assert.deepEqual(await read(), []);
          await Promise.all([
            submit(enter),
            submit(enter),
            submit(enter, other),
          ]);
          const manual = await (
            await req(path + '/orders', {
              id: randomUUID(),
              symbol: option,
              engine: 'tqsdk',
              side: 'long',
              quantity: 1,
            })
          ).json();
          const entries = await read();
          assert.equal(entries.length, 3);
          assert.equal(paperLedger(entries).positions.length, 3);
          const own = entries.find((entry) => entry.monitor?.id === row.id)!;
          assert.equal(own.price, 100.2);
          assert.equal(own.monitor?.name, '同名策略');
          await submit({ ...exit, entry_time: 99 });
          assert.equal((await read()).length, 3);
          await Promise.all([submit(exit), submit(exit)]);
          const partial = await read();
          assert.equal(partial.length, 4);
          assert.equal(partial[3].entryId, own.id);
          assert.equal(partial[3].quantity, 1);
          await submit({ ...exit, id: 'trade-2', quantity: 2 });
          const remaining = paperLedger(await read()).positions;
          assert.deepEqual(
            remaining.map((position) => position.remaining),
            [3, 1],
          );
          assert.equal(remaining[0].entry.monitor?.id, other.id);
          assert.equal(remaining[1].entry.id, manual.id);
          // Both ledgers must use the host's observation even if a tick
          // arrives while the SDK is persisting its checkpoint.
          const snapshots: MonitorQuotes = new Map();
          const abort = new AbortController().signal;
          const request = {
            ...enter,
            id: 'fill-3',
            order_id: 'opt-live',
            quantity: 1,
            entry_time: 200,
          };
          prices.set(option, 97);
          const exec = await monitorOptionQuote(
            market,
            snapshots,
            request,
            abort,
          );
          assert.equal(exec?.price, 97);
          prices.set(option, 200);
          const deliver = (order: typeof request) =>
            executeMonitorOrders(
              db,
              market,
              row,
              '同名策略',
              [order],
              abort,
              undefined,
              snapshots,
            );
          assert.equal(await deliver(request), undefined);
          const last = (await read()).at(-1)!;
          assert.equal(last.price, 97.2);
          snapshots.clear();
          assert.equal(await deliver(request), undefined);
          assert.equal((await read()).at(-1)!.id, last.id);
          const close = {
            ...request,
            id: 'trade-3',
            order_id: 'opt-exit',
            offset: 'close',
          };
          prices.set(option, 102);
          assert.equal(
            (await monitorOptionQuote(market, snapshots, close, abort))?.price,
            102,
          );
          prices.set(option, 203);
          assert.equal(await deliver(close), undefined);
          const sale = (await read()).at(-1)!;
          assert.equal(sale.entryId, last.id);
          assert.equal(sale.price, 101.8);
          assert.equal(
            await monitorOptionQuote(
              market,
              snapshots,
              { ...request, observed: 1 },
              abort,
            ),
            null,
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
