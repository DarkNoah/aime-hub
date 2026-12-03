import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import { DataSource } from 'typeorm';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import {
  executionPrice,
  paperFutureProduct,
  paperLedger,
  paperPnl,
  type PaperFill,
} from '../paper-trading.js';
import type { Quote, OrderBook, Instrument } from '../shared.js';
import { paperMark } from '../server/paper-trading/marks.js';
import { PaperTrading1796256000000 } from '../server/paper-trading/migration.js';
import { paperTradingRoutes } from '../server/paper-trading/routes.js';

const future = 'CFFEX.IM2612',
  option = 'CFFEX.MO2612-P-7000',
  stock = 'SSE.600000';
const now = Date.parse('2026-12-03T10:00:00+08:00') / 1000;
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
});
const dbUrl = process.env.QUANT_PAPER_TEST_DATABASE_URL;
test(
  'group ownership, concurrent partial closes, T+1 and contract-specific accounting',
  { skip: !dbUrl },
  async () => {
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
      await db.query('CREATE TABLE users(id text primary key)');
      await db.query("INSERT INTO users VALUES ('alice'),('bob')");
      const runner = db.createQueryRunner();
      try {
        await new PaperTrading1796256000000().up(runner);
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
      const routes = paperTradingRoutes(db, () => ({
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
      }));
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
    } finally {
      if (db.isInitialized) await db.destroy();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.destroy();
    }
  },
);
