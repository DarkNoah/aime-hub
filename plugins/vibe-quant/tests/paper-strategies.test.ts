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
  PaperStrategies1796342400000,
  messages,
} from '../server/paper-strategies/migration.js';
import { PaperTrading1796256000000 } from '../server/paper-trading/migration.js';
import { groups, fills } from '../server/paper-trading/orders.js';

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
      } finally {
        await runner.release();
      }
      const group = randomUUID();
      await db.query(
        `INSERT INTO ${groups}(id,user_id,name) VALUES($1,'alice','test')`,
        [group],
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
      assert.deepEqual(detail.state, { count: 1 });
      await worker.deliver();
      await worker.deliver();
      assert.equal(deliveries.length, 1);
      assert.deepEqual(deliveries[0].slice(0, 2), ['alice', 'thread1']);
      await paper.stop('alice', created.id);
      const next = await paper.create('alice', 'thread1', {
        ...input,
        source: `const signalSymbol='${future}';function onMarket(){if(positions.length) exit(positions[0].entryId); else enter("short");}`,
      });
      await worker.cycle();
      publish();
      await worker.cycle();
      assert.deepEqual((await paper.detail('alice', next.id)).positions, []);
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
          const alerts = deliveries.filter((d) => d[1] === 'demo-thread');
          assert.equal(alerts.length, 2);
          assert.match(String(alerts[0][3]), /移动保护/);
          assert.match(String(alerts[1][3]), /PAPER_QUOTE_UNAVAILABLE/);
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
