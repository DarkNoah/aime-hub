import { demoExchangeFixture } from './demo-exchange-fixture.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { noopObserve } from '@mastra/core/tools';
import { RequestContext } from '@mastra/core/request-context';
import type { PluginContext } from '@app/plugin-sdk/server';
import { createPaperStrategyTools } from '../mastra/tools/paper-strategies.js';
import type { QuantDependencies } from '../mastra/tools/context.js';
import { DataSource } from 'typeorm';
import type { Quote, Instrument, SyncStatus, Bar } from '../shared.js';
import { StrategyFeed } from '../server/sdk/feed.js';
import {
  runScript,
  inspectScript,
  type ScriptFrame,
} from '../server/paper-strategies/runtime.js';
import { marketFrame } from '../server/paper-strategies/market.js';
import { PaperStrategyStore } from '../server/paper-strategies/store.js';
import {
  PaperStrategyWorker,
  type RunnerMarket,
} from '../server/paper-strategies/worker.js';
import {
  PaperFillEvents1796428801000,
  PaperStrategies1796342400000,
  messages,
  registrations,
} from '../server/paper-strategies/migration.js';
import {
  PaperAccounts1796428800000,
  PaperTrading1796256000000,
  BinanceDemoOrders1796515202000,
  PaperCryptoQuantities1796515201000,
} from '../server/paper-trading/migration.js';
import {
  defaultPaperSettings,
  defaultCryptoSettings,
} from '../paper-trading.js';
import {
  groups,
  fills,
  recordPaperOrder,
} from '../server/paper-trading/orders.js';

const future = 'CFFEX.IM2612';
const put = 'CFFEX.MO2612-P-7000';
const index = 'SSE.000852';
const call = 'CFFEX.MO2612-C-7000';
const template = await readFile(
  new URL('../sdk/templates/intraday-paper.js', import.meta.url),
  'utf8',
);
const morning = Date.parse('2026-12-03T09:40:00+08:00') / 1000;
function minuteBar(time: number, close: number): Bar {
  return {
    symbol: index,
    duration: 60,
    time,
    open: close,
    high: close,
    low: close,
    close,
    volume: 100,
  };
}
function replayTemplate() {
  let state: ScriptFrame['state'] = {};
  return async (
    receivedAt: number,
    data: Partial<ScriptFrame['market']> = {},
    frame: Partial<Pick<ScriptFrame, 'positions' | 'lastOrders' | 'gap'>> = {},
  ) => {
    const result = await runScript(template, {
      market: { receivedAt, cursor: '', bars: [], quotes: [], ...data },
      positions: [],
      lastOrders: [],
      gap: false,
      ...frame,
      state,
    });
    state = result.state;
    return result.actions;
  };
}
const source = `const signalSymbol='${future}'; function onMarket(m) {
  state.count=(state.count||0)+1;
  if(!positions.length){enter("short"); triggerAgent("请检查实时行情");}
}`;
function quote(symbol: string, last: number, time = Date.now() / 1000): Quote {
  return {
    symbol,
    time,
    last,
    bid: last,
    ask: last,
    preClose: null,
    open: null,
    high: null,
    low: null,
    openInterest: null,
    amount: null,
    volume: 100,
    underlying: '',
  };
}
test('registration takes its owner and thread from the actual tool execution and honors abort', async () => {
  const calls: string[][] = [];
  const deps = {
    paper: {
      async create(owner: string, thread: string) {
        calls.push([owner, thread]);
        return { id: 'registration' };
      },
    },
  } as unknown as QuantDependencies;
  const context = {
    assertEnabled: async () => {},
    database: { query: async () => [{ role: 'user', banned: false }] },
    triggerThread: async () => {},
  } as unknown as PluginContext;
  const registry = createPaperStrategyTools(context, () => deps);
  const [tool] = await registry
    .find((t) => t.id.endsWith('_create'))!
    .getTools();
  assert.ok('execute' in tool && tool.execute);
  const requestContext = new RequestContext();
  requestContext.set('userId', 'alice');
  const input = {
    group_id: randomUUID(),
    source,
    name: 'IM',
    description: '多日监听',
  };
  const execution = { requestContext, observe: noopObserve };
  assert.deepEqual(await tool.execute(input, execution), {
    error: 'PAPER_CREATION_THREAD_REQUIRED',
  });
  requestContext.set('chatThreadId', 'origin');
  assert.deepEqual(await tool.execute(input, execution), {
    id: 'registration',
  });
  assert.deepEqual(
    await tool.execute(input, {
      ...execution,
      abortSignal: AbortSignal.abort(),
    }),
    { cancelled: true, message: '用户中止了操作' },
  );
  assert.deepEqual(calls, [['alice', 'origin']]);
});
test('synchronous script receives only JSON data and emits direction-only orders', async () => {
  assert.deepEqual(await inspectScript(source), {
    signalSymbol: future,
    symbols: [],
  });
  const frame = {
    market: { cursor: '1', receivedAt: 100, quotes: [], bars: [] },
    state: { count: 3 },
    gap: false,
    positions: [],
    lastOrders: [],
  };
  const result = await runScript(source, frame);
  assert.equal(result.state.count, 4);
  assert.deepEqual(result.actions, [
    { type: 'enter', direction: 'short', quantity: 1 },
    { type: 'trigger', prompt: '请检查实时行情' },
  ]);
  await assert.rejects(
    runScript(source.replace('enter("short")', 'enter("' + put + '")'), frame),
  );
  await assert.rejects(inspectScript('while(true){}'), /PAPER_SCRIPT_ERROR/);
});
test('the agent guide serves the exact executable intraday example', async () => {
  const context = {
    assertEnabled: async () => {},
    database: { query: async () => [{ role: 'user', banned: false }] },
    runtime: {
      paths: { pluginRoot: fileURLToPath(new URL('../', import.meta.url)) },
    },
  } as unknown as PluginContext;
  const [tool] = await createPaperStrategyTools(
    context,
    () => ({}) as QuantDependencies,
  )
    .find((t) => t.id.endsWith('_guide'))!
    .getTools();
  const requestContext = new RequestContext();
  requestContext.set('userId', 'alice');
  assert.ok('execute' in tool && tool.execute);
  const result = await tool.execute(
    {},
    { requestContext, observe: noopObserve },
  );
  assert.ok(result && 'template' in result && result.template);
  assert.equal(result.template.source, template);
  assert.deepEqual(await inspectScript(template), {
    signalSymbol: 'KQ.m@CFFEX.IM',
    symbols: [index],
  });
});

test('example confirms closed bars once, reports entry rejection once, and rearms the next day', async () => {
  const step = replayTemplate();
  const bar = (start: number, value: number) =>
    step(start + 60, { bars: [minuteBar(start, value)] });
  const entry = [{ type: 'enter', direction: 'long', quantity: 1 }];
  const rejection = {
    lastOrders: [{ action: entry[0], error: 'PAPER_NO_ELIGIBLE_OPTION' }],
  };
  assert.deepEqual(await bar(morning, 6998), []);
  assert.deepEqual(await bar(morning + 60, 7002), []);
  assert.deepEqual(await bar(morning + 60, 7002), []);
  assert.deepEqual(await bar(morning + 120, 7005), entry);
  assert.deepEqual(
    (await step(morning + 181, {}, rejection)).map((a) => a.type),
    ['trigger'],
  );
  assert.deepEqual(await step(morning + 182, {}, rejection), []);
  for (const [offset, close] of [
    [180, 6998],
    [240, 7002],
    [300, 7005],
  ]) {
    assert.deepEqual(await bar(morning + offset, close), []);
  }
  for (const [offset, close] of [
    [0, 6998],
    [60, 7002],
    [120, 7005],
  ]) {
    assert.deepEqual(
      await bar(morning + 86400 + offset, close),
      offset === 120 ? entry : [],
    );
  }
});
test('example requires fresh consecutive confirmations inside the entry window', async () => {
  for (const reason of [
    'gap',
    'missing minute',
    'late close',
    'still open',
    'cutoff',
    'starts above',
  ]) {
    const step = replayTemplate();
    const start = morning + (reason === 'cutoff' ? (5 * 60 + 2) * 60 : 0);
    await step(start + 60, {
      bars: [minuteBar(start, reason === 'starts above' ? 7001 : 6998)],
    });
    await step(start + 120, { bars: [minuteBar(start + 60, 7002)] });
    const end = start + (reason === 'missing minute' ? 240 : 180);
    const delay =
      reason === 'late close' ? 16 : reason === 'still open' ? -1 : 0;
    assert.deepEqual(
      await step(
        end + delay,
        { bars: [minuteBar(end - 60, 7005)] },
        { gap: reason === 'gap' },
      ),
      [],
      reason,
    );
  }
});
test('example protects held premiums before checking signals, including after missed end-of-day data', async () => {
  const p = {
    entryId: randomUUID(),
    symbol: call,
    entryTime: morning,
    entryPrice: 100,
    quantity: 1,
    direction: 'long' as const,
  };
  const close = [{ type: 'exit', entryId: p.entryId }];
  for (const time of [morning + (5 * 60 + 10) * 60, morning + 86400]) {
    assert.deepEqual(
      await replayTemplate()(time, {}, { positions: [p], gap: true }),
      close,
    );
  }
  const step = replayTemplate();
  const observe = (at: number, quotes: Quote[]) =>
    step(at, { quotes }, { positions: [p], gap: true });
  assert.deepEqual(
    await observe(morning + 1, [
      quote(call, 90, morning - 1),
      quote(index, 1, morning + 1),
    ]),
    [],
  );
  assert.deepEqual(
    (await observe(morning + 2, [quote(call, 110, morning + 2)])).map(
      (a) => a.type,
    ),
    ['trigger'],
  );
  assert.deepEqual(
    await observe(morning + 3, [quote(call, 112, morning + 3)]),
    [],
  );
  assert.deepEqual(
    await observe(morning + 4, [
      quote(call, 106.4, morning + 4),
      quote(call, 109, morning + 4),
    ]),
    close,
  );
  assert.deepEqual(
    await replayTemplate()(
      morning + 1,
      { quotes: [quote(call, 95, morning + 1)] },
      { positions: [p] },
    ),
    close,
  );
});
test('overlapping SDK tick windows suppress backfill and duplicated snapshots', () => {
  const feed = new StrategyFeed(100, true);
  const start = feed.cursor;
  const now = Date.now() / 1000;
  const tick = (id: number, seconds: number) => ({
    symbol: future,
    tickId: String(id),
    timeNs: String(BigInt(Math.floor(seconds * 1000)) * 1000000n),
  });
  feed.publish({
    quotes: [],
    bars: [],
    ticks: [
      tick(1, now - 150),
      tick(2, now - 1),
      tick(2, now - 1),
      tick(3, now),
    ] as never[],
  });
  const page = feed.read(start, new Set([future]))!;
  const seen = {};
  assert.deepEqual(
    marketFrame(page.batches, 'tqsdk', now - 5, seen, now)?.ticks.map(
      (t) => t.tickId,
    ),
    ['2', '3'],
  );
  assert.equal(
    marketFrame(page.batches, 'tqsdk', now - 5, seen, now),
    undefined,
  );
});

const url = process.env.QUANT_PAPER_TEST_DATABASE_URL;
test(
  'registered strategies trade the chosen option in their own group, trigger the bound chat and fence a stopped script',
  { skip: !url },
  async (t) => {
    const schema = 'scripts_' + randomUUID().replaceAll('-', '');
    const admin = await new DataSource({ type: 'postgres', url }).initialize();
    const db = new DataSource({
      type: 'postgres',
      url,
      extra: { options: '-c search_path=' + schema },
    });
    await admin.query('CREATE SCHEMA ' + schema);
    try {
      await db.initialize();
      await db.query('CREATE TABLE users(id text PRIMARY KEY, banned boolean)');
      await db.query("INSERT INTO users VALUES ('alice',false), ('bob',false)");
      const runner = db.createQueryRunner();
      try {
        await new PaperTrading1796256000000().up(runner);
        await new PaperStrategies1796342400000().up(runner);
        await new PaperAccounts1796428800000().up(runner);
        await new PaperFillEvents1796428801000().up(runner);
        await new PaperCryptoQuantities1796515201000().up(runner);
        await new BinanceDemoOrders1796515202000().up(runner);
      } finally {
        await runner.release();
      }
      const group = randomUUID();
      await db.query(
        `INSERT INTO ${groups}(id,user_id,name,settings) VALUES($1,'alice','test',$2)`,
        [
          group,
          {
            ...defaultPaperSettings,
            entryFee: { mode: 'percent', value: 1 },
            exitFee: { mode: 'fixed', value: 5 },
          },
        ],
      );
      const feed = new StrategyFeed(100, true);
      const deliveries: unknown[][] = [];
      const market: RunnerMarket = {
        config: { engine: 'tqsdk' },
        feed,
        state: {
          async instrument(_engine, symbol) {
            return {
              symbol,
              name: symbol,
              kind: symbol === put ? 'option' : 'future',
              volumeMultiple: 100,
            } as Instrument;
          },
        },
        store: {
          async quotes(_engine, symbols) {
            return symbols.map((s) => quote(s, 100));
          },
          async orderBooks() {
            return [];
          },
          async rows() {
            return [];
          },
          table: (n) => n,
        },
        subscriptions: {
          async retain() {
            return true;
          },
          async release() {},
        },
        status: () => ({ state: 'syncing' }) as SyncStatus,
        async select(owner, sourceSymbol, direction, quantity) {
          assert.deepEqual(
            [owner, sourceSymbol, direction, quantity],
            ['alice', future, 'short', 1],
          );
          return put;
        },
      };
      const paper = new PaperStrategyStore(db, () => market);
      const worker = new PaperStrategyWorker(db, market, async (...args) => {
        deliveries.push(args);
      });
      const input = {
        group_id: group,
        name: '跨日',
        description: '监听 IM 并保护 MO 仓位',
        source,
      };
      await assert.rejects(
        paper.create('bob', 'thread2', input),
        /PAPER_GROUP_MISSING/,
      );
      const scheduled = await paper.create('alice', 'thread1', {
        ...input,
        name: '明日',
        starts_at: new Date(Date.now() + 86400000).toISOString(),
      });
      assert.equal((await paper.list('alice'))[0].status, 'scheduled');
      await paper.stop('alice', scheduled.id);
      const created = await paper.create('alice', 'thread1', input);
      await assert.rejects(
        paper.create('alice', 'thread1', input),
        /STOP_FIRST/,
      );
      await assert.rejects(paper.stop('bob', created.id), /NOT_FOUND/);
      await worker.cycle();
      const publish = () =>
        feed.publish({ quotes: [quote(future, 7100)], bars: [] });
      publish();
      await worker.cycle();
      const detail = await paper.detail('alice', created.id);
      assert.equal(detail.positions[0]?.symbol, put, JSON.stringify(detail));
      assert.equal(detail.positions[0]?.direction, 'short');
      assert.equal(
        (detail.lastOrders as { fill: { fee: number } }[])[0].fill.fee,
        100,
      );
      assert.deepEqual(detail.state, { count: 1 });
      await worker.deliver();
      await worker.deliver();
      await worker.deliver();
      assert.equal(deliveries.length, 2);
      assert.ok(
        deliveries.every((d) => d[0] === 'alice' && d[1] === 'thread1'),
      );
      const entryMessage = deliveries.find((d) =>
        String(d[3]).includes('入场已成交'),
      );
      assert.ok(entryMessage);
      assert.match(
        String(entryMessage[3]),
        /CFFEX\.MO2612-P-7000 · 信号看跌 · 1 手 · 成交价 100 · 手续费 100 元/,
      );
      assert.ok(String(entryMessage[3]).includes(detail.positions[0].entryId));
      assert.ok(
        deliveries.some((d) => String(d[3]).includes('请检查实时行情')),
      );
      await paper.stop('alice', created.id);
      const next = await paper.create('alice', 'revision-thread', {
        ...input,
        source: `const signalSymbol='${future}';function onMarket(){if(positions.length) exit(positions[0].entryId); else enter("short");}`,
      });
      await worker.cycle();
      publish();
      await worker.cycle();
      const exited = await paper.detail('alice', next.id);
      assert.deepEqual(exited.positions, []);
      assert.equal(
        (exited.lastOrders as { fill: { fee: number } }[])[0].fill.fee,
        5,
      );
      let entered!: () => void, release!: () => void;
      const resolving = new Promise<void>((r) => {
        entered = r;
      });
      const hold = new Promise<void>((r) => {
        release = r;
      });
      market.select = async () => {
        entered();
        await hold;
        return put;
      };
      publish();
      const inflight = worker.cycle();
      await resolving;
      try {
        await paper.stop('alice', next.id);
      } finally {
        release();
      }
      await inflight;
      assert.deepEqual(await paper.list('alice'), []);
      assert.equal((await db.query(`SELECT * FROM ${fills}`)).length, 2);
      await worker.deliver();
      assert.equal(deliveries.length, 3);
      assert.equal(deliveries[2][1], 'revision-thread');
      assert.match(String(deliveries[2][3]), /离场已成交（策略委托）/);
      assert.deepEqual(await db.query(`SELECT * FROM ${messages}`), []);
      await t.test(
        'guide template opens the selected Call, alerts its chat, and retries a rejected exit at the later quote',
        async (t) => {
          // An earlier synthetic session keeps the registration eligible on PostgreSQL's real clock.
          const start =
            Math.floor((Date.now() / 1000 + 8 * 3600) / 86400) * 86400 -
            86400 -
            8 * 3600 +
            9 * 3600 +
            40 * 60;
          let now = start;
          t.mock.method(Date, 'now', () => now * 1000);
          let premium = 100;
          let stale = false;
          market.select = async (_owner, signalSymbol, direction) => {
            assert.equal(signalSymbol, 'KQ.m@CFFEX.IM');
            assert.equal(direction, 'long');
            return call;
          };
          market.store.quotes = async (_engine, symbols) =>
            symbols.map((s) =>
              quote(s, premium, now - (stale && s === call ? 100 : 0)),
            );
          market.state.instrument = async (_engine, symbol) =>
            ({
              symbol,
              name: symbol,
              kind: symbol === call ? 'option' : 'future',
              volumeMultiple: 100,
            }) as Instrument;
          const demo = await paper.create('alice', 'demo-thread', {
            ...input,
            name: '突破示例',
            source: template,
          });
          await worker.cycle();
          for (const value of [6998, 7002, 7005]) {
            now += 60;
            feed.publish({ bars: [minuteBar(now - 60, value)], quotes: [] });
            await worker.cycle();
          }
          const opened = await paper.detail('alice', demo.id);
          assert.equal(opened.groupId, group);
          assert.deepEqual(
            opened.positions.map((p) => [p.symbol, p.entryPrice, p.entryTime]),
            [[call, 100, now]],
          );
          await worker.deliver();
          const observe = async (seconds: number, price: number) => {
            now += seconds;
            premium = price;
            feed.publish({ bars: [], quotes: [quote(call, price, now)] });
            await worker.cycle();
          };
          await observe(1, 112);
          await worker.deliver();
          stale = true;
          await observe(1, 106);
          assert.deepEqual(
            await db.query(
              `SELECT * FROM ${messages} WHERE fill_sequence IS NOT NULL`,
            ),
            [],
          );
          assert.equal(
            (await paper.detail('alice', demo.id)).positions.length,
            1,
          );
          stale = false;
          await observe(1, 108);
          await worker.deliver();
          assert.equal(
            (await paper.detail('alice', demo.id)).positions.length,
            1,
          );
          await observe(4, 109);
          const closed = await paper.detail('alice', demo.id);
          assert.deepEqual(closed.positions, []);
          assert.deepEqual(
            (
              closed.lastOrders as { fill: { symbol: string; price: number } }[]
            ).map((r) => [r.fill.symbol, r.fill.price]),
            [[call, 109]],
          );
          await worker.deliver();
          const alerts = deliveries.filter((d) => d[1] === 'demo-thread');
          assert.equal(alerts.length, 4);
          assert.match(String(alerts[0][3]), /入场已成交/);
          assert.match(String(alerts[1][3]), /移动保护/);
          assert.match(String(alerts[2][3]), /PAPER_QUOTE_UNAVAILABLE/);
          assert.match(String(alerts[3][3]), /离场已成交[\s\S]*成交价 109/);
        },
      );
      await t.test(
        'manual partial and final exits notify the owning chat in fill order across expiry, rollback and retries',
        async () => {
          const script = await paper.create('alice', 'manual-exit-thread', {
            ...input,
            name: '分笔平仓',
          });
          market.store.quotes = async (_engine, symbols) =>
            symbols.map((s) => quote(s, 100));
          const opening = {
            id: randomUUID(),
            engine: 'tqsdk',
            symbol: call,
            side: 'long',
            quantity: 3,
          } as const;
          const strategy = {
            id: script.id,
            name: '分笔平仓',
            direction: 'long',
          } as const;
          await assert.rejects(
            db.transaction(async (tx) => {
              await recordPaperOrder(
                tx,
                market,
                'alice',
                group,
                opening,
                strategy,
              );
              throw new Error('rollback');
            }),
            /rollback/,
          );
          assert.deepEqual(
            await db.query(`SELECT id FROM ${messages} WHERE strategy_id=$1`, [
              script.id,
            ]),
            [],
          );
          await db.transaction((tx) =>
            recordPaperOrder(tx, market, 'alice', group, opening, strategy),
          );
          await db.query(
            `UPDATE ${registrations} SET ends_at=now() WHERE id=$1`,
            [script.id],
          );
          await worker.cycle();
          const close = {
            ...opening,
            id: randomUUID(),
            entryId: opening.id,
            quantity: 1,
          };
          const replay = () =>
            db.transaction((tx) =>
              recordPaperOrder(tx, market, 'alice', group, close),
            );
          const [first, second] = await Promise.all([replay(), replay()]);
          assert.deepEqual(first, second);
          const final = { ...close, id: randomUUID(), quantity: 2 };
          await db.transaction((tx) =>
            recordPaperOrder(tx, market, 'alice', group, final),
          );
          await db.transaction((tx) =>
            recordPaperOrder(tx, market, 'alice', group, {
              ...opening,
              id: randomUUID(),
            }),
          );
          const attempts: string[] = [];
          const accepted = new Map<string, string>();
          const retry = new PaperStrategyWorker(
            db,
            market,
            async (owner, thread, id, prompt) => {
              assert.deepEqual(
                [owner, thread],
                ['alice', 'manual-exit-thread'],
              );
              attempts.push(id);
              accepted.set(id, prompt);
              if (attempts.length === 1)
                throw new Error('acceptance acknowledgment lost');
            },
          );
          await retry.deliver();
          await retry.deliver();
          assert.equal(
            attempts.length,
            1,
            'later fills wait for the earlier delivery retry',
          );
          await db.query(`UPDATE ${messages} SET due=now() WHERE id=$1`, [
            attempts[0],
          ]);
          for (let i = 0; i < 4; i++) await retry.deliver();
          assert.equal(attempts.length, 4);
          assert.equal(attempts[0], attempts[1]);
          const prompts = [...accepted.values()];
          assert.equal(prompts.length, 3);
          assert.ok(prompts[0].includes(opening.id));
          assert.ok(prompts[1].includes(close.id));
          assert.ok(prompts[2].includes(final.id));
          assert.match(prompts[1], /离场已成交（手动委托）[\s\S]*1 手/);
          assert.match(prompts[2], /离场已成交（手动委托）[\s\S]*2 手/);
          assert.deepEqual(await db.query(`SELECT id FROM ${messages}`), []);
          await retry.shutdown();
        },
      );
      await t.test(
        'Binance scripts trade the signal pair, open a fractional short and close its remaining lot',
        async () => {
          const fx = demoExchangeFixture(db);
          fx.behavior.hedge = true;
          const cryptoId = randomUUID();
          await db.query(
            `INSERT INTO ${groups}(id,user_id,name,settings) VALUES($1,'alice','crypto',$2)`,
            [cryptoId, { ...defaultCryptoSettings, execution: 'binance-demo' }],
          );
          await db.transaction((tx) =>
            fx.broker.bind(tx, 'alice', cryptoId, fx.credentials),
          );
          const btc = 'BINANCE.BTCUSDT';
          const binance: RunnerMarket = {
            ...market,
            demo: fx.broker,
            config: { engine: 'binance' },
            feed: new StrategyFeed(50, true),
            subscriptions: fx.broker,
            status: () => ({ ...market.status(), state: 'starting' }),
            state: {
              async instrument() {
                throw Error('Demo requires its own catalog');
              },
            },
            store: {
              ...market.store,
              async quotes() {
                throw Error('Demo requires its own market data');
              },
            },
            select: async () => {
              throw Error('Crypto strategies must not select domestic options');
            },
          };
          const store = new PaperStrategyStore(db, () => binance);
          const worker = new PaperStrategyWorker(db, binance, async () => {});
          try {
            for (const [symbol, direction] of [
              [btc, 'long'],
              [btc + '-PERP', 'short'],
            ]) {
              const registration = {
                group_id: cryptoId,
                name: symbol,
                description: '币本位数量',
                source: `const signalSymbol='${symbol}'; function onMarket() { if (positions.length) exit(positions[0].entryId); else enter('${direction}', 0.003${direction === 'short' ? ', 4' : ''}); }`,
              };
              await assert.rejects(
                store.create('alice', 'crypto', {
                  ...registration,
                  group_id: group,
                }),
                /PAPER_ACCOUNT_TYPE_MISMATCH/,
              );
              const created = await store.create(
                'alice',
                'crypto',
                registration,
              );
              await worker.cycle();
              const tick = async (price: number) => {
                fx.behavior.lastPrice = price;
                await new Promise((resolve) => setTimeout(resolve, 2100));
              };
              await tick(50000);
              await worker.cycle();
              await fx.broker.process();
              const opened = await store.detail('alice', created.id);
              assert.deepEqual(
                opened.positions.map((p) => [
                  p.symbol,
                  p.direction,
                  p.quantity,
                ]),
                [[symbol, direction, 0.003]],
              );
              assert.ok(
                (
                  opened.lastOrders as { fill: { exchangeOrderId: string } }[]
                )[0].fill.exchangeOrderId,
              );
              assert.equal(opened.quotes[0].last, 50000);
              assert.ok(fx.requests.some((r) => r.path.endsWith('/klines')));
              await tick(50001);
              await worker.cycle();
              await fx.broker.process();
              assert.deepEqual(
                (await store.detail('alice', created.id)).positions,
                [],
              );
              await store.stop('alice', created.id);
            }
          } finally {
            await worker.shutdown();
          }
        },
      );
      await worker.shutdown();
    } finally {
      if (db.isInitialized) await db.destroy();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.destroy();
    }
  },
);
