import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { PluginContext } from '@app/plugin-sdk/server';
import { parseConfig } from '../server/config.js';
import { MarketStore } from '../server/clickhouse.js';
import { StateStore } from '../server/state-store.js';
import { SyncWorker } from '../server/worker.js';
import { ProductSyncStore } from '../server/product-sync/store.js';
import { StrategySubscriptions } from '../server/sdk/subscriptions.js';
import { optionVolumePrefix } from '../server/strategies/option-chain.js';
import { paperMarks } from '../server/paper-trading/marks.js';
import type { Instrument, Quote } from '../shared.js';

test('overlapping readers immediately reuse the newest source quote and retain its timestamp', async () => {
  const store = new MarketStore({ engine: 'tqsdk' } as ReturnType<
    typeof parseConfig
  >);
  const symbol = 'CFFEX.IM2612';
  const time = Date.now() / 1000;
  let queries = 0;
  store.request = async () => {
    queries++;
    return '{"data":[]}';
  };
  const quote = { symbol, time, last: 7123 } as Quote;
  store.observeQuotes('tqsdk', [
    quote,
    { ...quote, time: time - 1, last: 7000 },
  ]);
  const [snapshot, marks] = await Promise.all([
    store.quotes('tqsdk', [symbol]),
    paperMarks(store, 'tqsdk', [symbol]),
  ]);
  assert.equal(snapshot[0].last, marks[0].price);
  assert.equal(marks[0].executionTime, time);
  assert.equal(queries, 0);
  store.clearLive();
  assert.deepEqual(await store.quotes('tqsdk', [symbol]), []);
  assert.equal(queries, 1);
});

test('option snapshot keeps distinct closed minutes and prefers the local update on overlap', async () => {
  const market = new MarketStore({ clickhouseReadOnly: true } as ReturnType<
    typeof parseConfig
  >);
  const symbol = 'CFFEX.MO2701-C-5000';
  const bar = (time: number, volume: number) => ({
    time,
    volume,
    symbol,
    duration: 60,
    open: 20,
    high: 20,
    low: 20,
    close: 20,
  });
  market.request = async (_sql, params) => {
    assert.deepEqual([params?.since, params?.minute], ['120', '240']);
    return JSON.stringify({ data: [bar(120, 3), bar(180, 2)] });
  };
  await market.write(
    'tqsdk',
    [],
    [bar(60, 12), bar(180, 0), bar(240, 4), bar(300, 10)],
  );
  const snapshot = await market.minuteSnapshot('tqsdk', [symbol], 240, 120);
  assert.deepEqual(
    snapshot.map((row) => [row.time, row.volume]),
    [
      [120, 3],
      [180, 0],
      [240, 4],
    ],
  );
});

test(
  'one writer updates its existing Python session and commits product progress after the bars',
  {
    skip: process.env.QUANT_INTEGRATION !== '1',
    timeout: 30_000,
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'quant-shared-worker-'));
    const config = parseConfig({
      engine: 'tqsdk',
      tqUser: 'fixture',
      tqPassword: 'fixture',
      clickhouseUrl: 'http://127.0.0.1:18124',
      clickhouseUser: 'test',
      clickhousePassword: 'test-only-local',
      clickhouseDatabase: 'quant_shared_' + randomUUID().replaceAll('-', ''),
      historyBars: 100,
      flushSeconds: 1,
      pollSeconds: 5,
      maxSubscriptions: 2,
      beforeOpenMinutes: 5,
      afterCloseMinutes: 10,
    });
    const state = new StateStore(config),
      store = new MarketStore(config),
      products = new ProductSyncStore(config);
    const leases = new StrategySubscriptions(config);
    const worker = new SyncWorker(
      {
        runtime: { paths: { pluginRoot: root } },
        assertEnabled: async () => {},
      } as unknown as PluginContext,
      config,
      store,
      state,
      async () => 'python3',
      undefined,
      products,
    );
    const future = 'CFFEX.IM2612',
      other = 'CFFEX.IM2701';
    await state.request('CREATE DATABASE ' + config.clickhouseDatabase);
    try {
      await state.initialize();
      await store.initialize();
      await products.initialize();
      const instruments = [future, other].map(
        (symbol) =>
          ({
            symbol,
            name: symbol,
            kind: 'future',
            exchange: 'CFFEX',
            product: 'IM',
            underlying: '',
            expired: false,
            priceTick: 0.2,
            volumeMultiple: 200,
          }) as Instrument,
      );
      await state.saveCatalog('tqsdk', instruments);
      await products.setSelected('tqsdk', 'owner', future, true);
      const path = join(root, 'plans');
      await mkdir(join(root, 'worker'));
      await writeFile(
        join(root, 'worker/main.py'),
        `
import json, os, sys, time
for line in sys.stdin:
    plan = json.loads(line)
    with open(${JSON.stringify(path)}, 'a') as f:
        f.write(json.dumps([os.getpid(), plan['symbols'], plan['paper'], list(plan['products']), plan.get('loadCatalog')]) + '\\n')
    if plan.get('loadCatalog'):
        print(json.dumps({'type':'catalog','instruments':${JSON.stringify(instruments).replaceAll('false', 'False')}}))
        print('{"type":"catalog_complete"}')
    minute = int(time.time() // 60) * 60 - 60
    bar = dict(symbol='${future}',duration=60,time=minute,open=1,low=1,high=1,close=1,volume=10)
    progress = dict(symbol='${future}',latest={'60':minute},firstBarAt=minute,lastBarAt=minute,outcome='ready')
    print(json.dumps(dict(type='data',quotes=[],bars=[bar],progress=[progress])), flush=True)
`,
      );
      worker.start();
      async function until<T>(
        read: () => Promise<T>,
        check: (value: T) => boolean,
      ) {
        for (let i = 0; i < 80; i++) {
          const value = await read();
          if (check(value)) return value;
          await delay(100);
        }
        throw new Error('Expected collector update');
      }
      const plans = async (): Promise<
        [number, string[], string[], string[], boolean | null][]
      > => {
        const data = await readFile(path, 'utf8').catch(() => '');
        return data
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      };
      await until(plans, (rows) => rows.length === 1);
      await leases.retainView('owner', randomUUID(), other, true);
      const rows = await until(plans, (rows) =>
        rows.some((row) => row[2].includes(other)),
      );
      assert.equal(new Set(rows.map((row) => row[0])).size, 1);
      assert.deepEqual(rows.at(-1)!.slice(1, 4), [[], [other], [future]]);
      await until(
        () => products.overview('tqsdk', 'owner'),
        (overview) => overview.ready === 1,
      );
      assert.equal(
        (await store.bars('tqsdk', future, 60, { rebuildTicks: false }))[0]
          .volume,
        10,
      );
      // A standalone read-only collector can have the same minute in memory
      // and in ClickHouse. The selected option volume must include it once.
      const readOnly = new MarketStore({ ...config, clickhouseReadOnly: true });
      const [saved] = await store.bars('tqsdk', future, 60, {
        rebuildTicks: false,
      });
      await readOnly.write(
        'tqsdk',
        [],
        [
          { ...saved, volume: 16 },
          { ...saved, time: saved.time + 60, volume: 4 },
        ],
      );
      const prefix = await optionVolumePrefix(
        readOnly,
        'tqsdk',
        [future],
        saved.time + 120,
      );
      assert.equal(
        prefix.reduce((sum, row) => sum + row.lots, 0),
        20,
      );
      let prepared = 0;
      const peer = new SyncWorker(
        { assertEnabled: async () => {} } as unknown as PluginContext,
        { ...config, clickhouseReadOnly: true },
        readOnly,
        state,
        async () => {
          prepared++;
          throw new Error('Read-only peer opened another upstream');
        },
      );
      peer.start();
      try {
        await until(
          async () => peer.getStatus(),
          (status) => status.state === 'standby',
        );
        assert.equal(prepared, 0);
        assert.equal(
          (await readOnly.minuteSnapshot('tqsdk', [future], saved.time))[0]
            .volume,
          10,
        );
      } finally {
        await peer.stop();
      }
      await worker.stop();
      worker.start();
      const restarted = await until(
        plans,
        (value) => value.length > rows.length,
      );
      assert.equal(restarted.at(-1)![4], false);
    } finally {
      await worker.stop();
      await state.request('DROP DATABASE ' + config.clickhouseDatabase);
      await rm(root, { recursive: true, force: true });
    }
  },
);
