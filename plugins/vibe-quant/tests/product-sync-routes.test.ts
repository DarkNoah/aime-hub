import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import type { Bar, Instrument } from '../shared.js';
import { parseConfig } from '../server/config.js';
import { MarketStore } from '../server/clickhouse.js';
import { StateStore } from '../server/state-store.js';
import { ProductSyncStore } from '../server/product-sync/store.js';
import { productSyncRoutes } from '../server/product-sync/routes.js';
import {
  createPreviewCalculator,
  readOptionPreview,
} from '../server/product-sync/option-preview.js';
import { watchlistRoutes } from '../server/watchlist-routes.js';
import { paperInstruments } from '../server/paper-trading/instruments.js';
import {
  selectedOption,
  waitForWebhookOption,
} from '../server/paper-trading/webhook-option.js';

const previewPython = resolve(
  process.env.QUANT_PYTHON ??
    resolve(
      import.meta.dirname,
      '../../../workspaces/plugins/vibe-quant/.venv/bin/python',
    ),
);

test('a saved selection uses the authenticated account, and rejects wildcards and non-Tq engines', async () => {
  const config = { engine: 'tqsdk', clickhouseReadOnly: true } as const;
  let engine: 'tqsdk' | 'tdx' = 'tqsdk';
  const products = {
    async preferredMode() {
      return 'off' as const;
    },
    async saveMode() {},
    async overview() {
      return { options: [], matched: 0, ready: 0, selectedContracts: 0 };
    },
    async contracts() {
      return { items: [], nextCursor: null };
    },
    async setSelected(
      source: string,
      userId: string,
      key: string,
      selected: boolean,
    ) {
      assert.deepEqual(
        [source, userId, key, selected],
        ['tqsdk', 'reader', 'CFFEX.MO', true],
      );
      return true;
    },
  };
  const app = new Hono<PluginHttpEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', 'reader');
    await next();
  });
  app.route(
    '/product-sync',
    productSyncRoutes(
      () => ({ config: { ...config, engine }, products }),
      async (owner, source, mode) => {
        assert.deepEqual(
          [owner, source, mode],
          ['reader', 'CFFEX.IF2612', undefined],
        );
        return { available: true };
      },
    ),
  );
  const select = (key: string) =>
    app.request('/product-sync', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, selected: true }),
    });
  assert.equal((await select('CFFEX.*')).status, 400);
  assert.equal((await select('CFFEX.MO')).status, 200);
  const preview = '/product-sync/option-preview?symbol=CFFEX.IF2612';
  assert.deepEqual(await (await app.request(preview)).json(), {
    available: true,
  });
  assert.equal((await app.request(preview + '&mode=unknown')).status, 400);
  assert.equal(
    (await (await app.request('/product-sync')).json()).writable,
    false,
  );
  engine = 'tdx';
  assert.equal((await select('CFFEX.MO')).status, 400);
  assert.equal((await app.request(preview)).status, 400);
});

test(
  'previews thin, unquoted and recently quoted contracts through the local market store',
  {
    skip: !existsSync(previewPython),
  },
  async () => {
    const source = 'CFFEX.IM2701';
    const index = 'SSE.000852';
    const call = 'CFFEX.MO2701-C-5000';
    const put = 'CFFEX.MO2701-P-5100';
    const time = Date.parse('2026-11-20T10:00:00+08:00') / 1000;
    const bar = (symbol: string, close: number, stamp = time, volume = 20) => ({
      symbol,
      close,
      duration: 60,
      time: stamp,
      open: close,
      high: close,
      low: close,
      volume,
    });
    const catalog: Instrument[] = [call, put].map((symbol) => ({
      symbol,
      name: symbol,
      kind: 'option',
      exchange: 'CFFEX',
      product: 'MO',
      priceTick: 0.2,
      underlying: index,
      expired: false,
    }));
    let optionBars = [bar(call, 75, time, 1), bar(put, 75, time - 60)];
    let earlierTrades = true;
    let spotBars = [bar(index, 5050, time - 60), bar(index, 5050)];
    let futureBars = [bar(source, 5200)];
    let confirmed: Bar[] = [];
    const calculate = createPreviewCalculator(
      resolve(import.meta.dirname, '..'),
      async () => previewPython,
    );
    const read = (execution?: { time: number; quantity: number }) =>
      readOptionPreview(
        {
          async syncedOptions(user, contract, onlyCheck) {
            assert.deepEqual(
              [user, contract, onlyCheck],
              ['reader', source, false],
            );
            return catalog;
          },
        },
        {
          async bars(_engine, symbol) {
            return symbol === source ? futureBars : spotBars;
          },
          async minuteSnapshot(_engine, symbols, minute, since) {
            assert.deepEqual(symbols, [call, put]);
            assert.equal(minute, time);
            assert.equal(since, time - 240);
            return optionBars;
          },
          localMinutes() {
            return [];
          },
          table() {
            return 'bars';
          },
          async rows<T>(_sql: string, params?: Record<string, string>) {
            assert.equal(Number(params?.start), time - 240);
            return (
              earlierTrades
                ? [call, put].map((symbol) => ({
                    symbol,
                    stamp: time - 600,
                    lots: 5,
                  }))
                : []
            ) as T[];
          },
        },
        calculate,
        'reader',
        source,
        'time_value_third',
        new AbortController().signal,
        execution && { ...execution, feed: { closedMinutes: () => confirmed } },
      );
    assert.deepEqual(await read(), {
      available: true,
      asOf: time + 60,
      call,
      put,
      fallback: {
        call: { basis: 'low_volume', asOf: time + 60 },
        put: { basis: 'recent', asOf: time },
      },
    });
    const signal = { time: time + 75, quantity: 1 };
    const picked = await read(signal);
    assert.deepEqual(picked, {
      available: true,
      asOf: time + 60,
      call: null,
      put,
      fallback: { put: { basis: 'recent', asOf: time } },
      participationRate: 0.1,
      rejections: {
        call: { INSUFFICIENT_VOLUME: 1 },
      },
    });
    let attempts = 0;
    assert.equal(
      await waitForWebhookOption(new AbortController().signal, async () => {
        assert.equal(++attempts, 1);
        return selectedOption(picked, source, 'short', 1, signal.time);
      }),
      put,
    );
    assert.equal((await read({ ...signal, quantity: 3 })).put, null);
    confirmed = [bar(put, 75, time, 30)];
    assert.equal((await read({ ...signal, quantity: 3 })).put, put);
    confirmed = [bar(put, 75, time, 0)];
    assert.equal((await read(signal)).put, null);
    confirmed = [];
    spotBars = [bar(index, 5050, time - 60)];
    assert.equal((await read(signal)).put, put);
    spotBars.push(bar(index, 5050));
    optionBars = [bar(call, 75, time, 0), bar(put, 10, time, 100)];
    assert.deepEqual((await read(signal)).rejections, {
      call: { NO_TRADES: 1 },
      put: { BELOW_INTRINSIC: 1 },
    });
    optionBars = [bar(call, 75, time, 100), bar(put, 75, time, 100)];
    assert.deepEqual(await read(signal), {
      available: true,
      asOf: time + 60,
      call,
      put,
    });
    assert.deepEqual(await read({ ...signal, time: time + 120 }), {
      available: true,
      asOf: time + 60,
      call,
      put,
      fallback: {
        call: { basis: 'recent', asOf: time + 60 },
        put: { basis: 'recent', asOf: time + 60 },
      },
    });
    assert.deepEqual(await read({ ...signal, time: time + 180 }), {
      available: true,
      waitingFor: source,
    });
    optionBars = [];
    assert.deepEqual((await read()).fallback?.put, {
      basis: 'nearest_strike',
      asOf: time + 60,
    });
    spotBars = [];
    assert.deepEqual(await read(signal), {
      available: true,
      waitingFor: index,
    });
    assert.deepEqual((await read()).fallback?.call, {
      basis: 'futures_strike',
      asOf: time + 60,
    });
    earlierTrades = false;
    optionBars = [bar(call, 75, time, 0)];
    assert.deepEqual((await read()).waitingForTrade, ['call', 'put']);
    futureBars = [];
    assert.deepEqual(await read(), { available: true, waitingFor: index });
  },
);

test(
  'real ClickHouse: browse the full chain and open saved bars at the live limit and after expiry',
  { skip: process.env.QUANT_INTEGRATION !== '1' },
  async (t) => {
    const config = parseConfig({
      engine: 'tqsdk',
      tqUser: 'fixture',
      tqPassword: 'fixture',
      clickhouseUrl: 'http://127.0.0.1:18124',
      clickhouseUser: 'test',
      clickhousePassword: 'test-only-local',
      clickhouseDatabase: `quant_watch_${randomUUID().replaceAll('-', '')}`,
      flushSeconds: 1,
      pollSeconds: 5,
      historyBars: 100,
      maxSubscriptions: 1,
      beforeOpenMinutes: 5,
      afterCloseMinutes: 10,
    });
    const state = new StateStore(config);
    const store = new MarketStore(config);
    const products = new ProductSyncStore(config);
    await state.request(`CREATE DATABASE ${config.clickhouseDatabase}`);
    t.after(() => state.request(`DROP DATABASE ${config.clickhouseDatabase}`));
    await state.initialize();
    await store.initialize();
    await products.initialize();
    const app = new Hono<PluginHttpEnv>();
    app.use('*', async (c, next) => {
      c.set('userId', 'reader');
      await next();
    });
    app.route(
      '/',
      watchlistRoutes(() => ({ config, state, store })),
    );
    const calculate = createPreviewCalculator(
      resolve(import.meta.dirname, '..'),
      async () => previewPython,
    );
    app.route(
      '/product-sync',
      productSyncRoutes(
        () => ({ config, products }),
        (owner, source, mode, signal) =>
          readOptionPreview(
            products,
            store,
            calculate,
            owner,
            source,
            mode,
            signal,
          ),
      ),
    );
    const write = (path: string, method: string, body: unknown) =>
      app.request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const catalog: Instrument[] = Array.from({ length: 64 }, (_, i) => ({
      symbol: `CFFEX.MO2701-C-${5000 + i * 50}`,
      name: '中证1000',
      exchange: 'CFFEX',
      product: 'MO',
      kind: 'option',
      expired: false,
      priceTick: 0.2,
      underlying: 'SSE.000852',
    }));
    const [live, saved, empty] = catalog;
    await state.saveCatalog('tqsdk', catalog);
    assert.equal(
      (await write('/product-sync', 'PUT', { key: 'CFFEX.MO', selected: true }))
        .status,
      200,
    );
    assert.equal(
      (await (await app.request('/product-sync')).json()).matched,
      64,
    );
    assert.deepEqual(await (await app.request('/watchlist')).json(), []);
    const timestamp = 1700000040;
    await store.write(
      'tqsdk',
      [],
      [
        {
          symbol: saved.symbol,
          duration: 60,
          time: timestamp,
          open: 1,
          high: 2,
          low: 1,
          close: 2,
          volume: 10,
        },
      ],
    );
    const page = await (await app.request('/instruments?q=MO&paged=1')).json();
    assert.equal(page.items.length, 60);
    assert.equal(
      page.items.find((item: Instrument) => item.symbol === saved.symbol)
        .localHistory,
      true,
    );
    const next = await (
      await app.request(
        `/instruments?q=MO&paged=1&cursor=${encodeURIComponent(page.nextCursor)}`,
      )
    ).json();
    assert.equal(next.items.length, 4);
    assert.equal(next.nextCursor, null);
    assert.equal(
      new Set([...page.items, ...next.items].map((item) => item.symbol)).size,
      64,
    );
    assert.ok(
      Array.isArray(await (await app.request('/instruments?q=MO')).json()),
    );
    const add = (symbol: string) => write('/watchlist', 'POST', { symbol });
    assert.equal((await (await add(live.symbol)).json()).enabled, true);
    assert.equal((await (await add(saved.symbol)).json()).enabled, false);
    assert.equal((await add(empty.symbol)).status, 409);
    assert.equal(await state.owns('reader', saved.symbol), true);
    assert.equal(
      (await store.bars('tqsdk', saved.symbol, 60, { rebuildTicks: false }))[0]
        .close,
      2,
    );
    await state.acquireLease('tqsdk', 'fixture');
    await products.record('tqsdk', 'fixture', [
      {
        symbol: saved.symbol,
        firstBarAt: timestamp,
        lastBarAt: timestamp,
        latest: { 60: timestamp },
        outcome: 'ready',
      },
    ]);
    await state.saveCatalog('tqsdk', [{ ...saved, expired: true }]);
    const expired = await (
      await app.request(`/instruments?paged=1&q=${saved.symbol}`)
    ).json();
    assert.equal(expired.items[0].expired, true);
    assert.equal(expired.items[0].localHistory, true);
    const mixed = await state.searchPage(
      'tqsdk',
      'MO2701',
      'option',
      undefined,
      true,
    );
    const mixedTail = await state.searchPage(
      'tqsdk',
      'MO2701',
      'option',
      { rank: 1, symbol: mixed.items.at(-1)!.symbol },
      true,
    );
    assert.equal(
      new Set([...mixed.items, ...mixedTail.items].map((row) => row.symbol))
        .size,
      catalog.length,
    );
    assert.equal(mixedTail.items.at(-1)?.symbol, saved.symbol);
    assert.equal(mixedTail.nextCursor, null);
    await app.request(`/watchlist/${saved.symbol}`, { method: 'DELETE' });
    assert.equal((await (await add(saved.symbol)).json()).enabled, false);
    assert.deepEqual(await state.subscriptions('tqsdk'), [live.symbol]);

    // Old self-selected contracts and manual imports may predate product archive progress.
    const old = {
      ...live,
      symbol: 'CFFEX.IM2610',
      name: '中证1000十月',
      kind: 'future' as const,
      expired: true,
    };
    const missing = 'CFFEX.IM2609';
    const legacy = [
      old.symbol,
      missing,
      'SHFE.au2606C800',
      'SSE.10008000',
      'KQ.m@CFFEX.IM',
      ...Array.from(
        { length: 63 },
        (_, n) => `CFFEX.IO2608-P-${4000 + n * 50}`,
      ),
    ];
    await state.saveCatalog('tqsdk', [old, { ...old, symbol: 'CFFEX.IM2501' }]);
    await store.write(
      'tqsdk',
      [],
      legacy.map((symbol) => ({
        symbol,
        duration: 300,
        time: timestamp,
        open: 10,
        high: 12,
        low: 9,
        close: 11,
        volume: 5,
      })),
    );
    const search = async (q: string, kind = 'all') =>
      (
        await (
          await app.request(
            `/instruments?paged=1&q=${encodeURIComponent(q)}&kind=${kind}`,
          )
        ).json()
      ).items as Instrument[];
    assert.equal((await search('IM2610', 'future'))[0].expired, true);
    assert.equal((await search('十月', 'future'))[0].symbol, old.symbol);
    assert.equal((await search('IM2609', 'future'))[0].historyOnly, true);
    assert.equal((await search('IM2609', 'future'))[0].expired, false);
    assert.equal((await search('IM2609', 'option')).length, 0);
    assert.equal((await search('au2606', 'option'))[0].symbol, legacy[2]);
    assert.equal((await search('10008000', 'option'))[0].symbol, legacy[3]);
    assert.equal((await search('IM主连'))[0].symbol, legacy[4]);
    assert.equal((await search('IM2501')).length, 0);
    const archivePage = await state.searchPage(
      'tqsdk',
      'IO2608',
      'option',
      undefined,
      true,
    );
    const archiveTail = await state.searchPage(
      'tqsdk',
      'IO2608',
      'option',
      { rank: 2, symbol: archivePage.items.at(-1)!.symbol },
      true,
    );
    assert.match(archivePage.nextCursor!, /^2:CFFEX\.IO2608/);
    assert.equal(archiveTail.nextCursor, null);
    assert.equal(
      new Set(
        [...archivePage.items, ...archiveTail.items].map((row) => row.symbol),
      ).size,
      63,
    );
    assert.equal(
      (await state.viewInstrument('tqsdk', missing))?.historyOnly,
      true,
    );
    assert.equal(
      await state.viewInstrument('tqsdk', 'CFFEX.IM2501'),
      undefined,
    );
    assert.equal(await state.viewInstrument('tdx', missing), undefined);
    assert.deepEqual(await store.storedDurations('tqsdk', missing), [300]);
    assert.equal((await (await add(missing)).json()).enabled, false);
    assert.ok(
      (await state.watchlist('reader', 'tqsdk')).some(
        (row) => row.symbol === missing && row.historyOnly,
      ),
    );
    await app.request(`/watchlist/${missing}`, { method: 'DELETE' });
    assert.equal(await state.owns('reader', missing), false);
    assert.equal((await search('IM2609'))[0].localHistory, true);
    assert.deepEqual(await state.subscriptions('tqsdk'), [live.symbol]);

    await t.test(
      'previews only synchronized options for the same account, underlying and closed minute',
      async () => {
        const source = 'CFFEX.IM2701';
        const put = 'CFFEX.MO2701-P-5100';
        const minute = Date.parse('2026-11-20T10:00:00+08:00') / 1000;
        const bar = (symbol: string, close: number, time = minute) => ({
          symbol,
          duration: 60,
          time,
          open: close,
          close,
          high: close,
          low: close,
          volume: 20,
        });
        const read = async (symbol: string, selected = true) =>
          (
            await app.request(
              '/product-sync/option-preview?symbol=' +
                symbol +
                (selected ? '&mode=time_value_third' : ''),
            )
          ).json();
        await state.saveCatalog('tqsdk', [{ ...live, symbol: put }]);
        await store.write(
          'tqsdk',
          [],
          [
            bar(source, 5200),
            bar('SSE.000852', 5050),
            bar(live.symbol, 75),
            bar(put, 75),
          ],
        );
        assert.deepEqual(await read(source, false), { available: true });
        assert.deepEqual(await read(source), {
          available: true,
          asOf: minute + 60,
          call: live.symbol,
          put,
        });
        const near = 'NEAR@CFFEX.IM';
        const saved = await app.request('/product-sync/option-preference', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ symbol: near, mode: 'time_value_third' }),
        });
        assert.equal(saved.status, 200);
        const previewFor = async (actual: string, preference: string) =>
          (
            await app.request(
              '/product-sync/option-preview?' +
                new URLSearchParams({ symbol: actual, preference }),
            )
          ).json();
        assert.deepEqual(await previewFor(source, near), {
          available: true,
          mode: 'time_value_third',
          asOf: minute + 60,
          call: live.symbol,
          put,
        });
        assert.deepEqual(await previewFor(source, 'KQ.m@CFFEX.IM'), {
          available: true,
          mode: 'off',
        });
        assert.deepEqual(await previewFor('CFFEX.IM2702', near), {
          available: false,
          mode: 'time_value_third',
        });
        assert.deepEqual(await read('CFFEX.IM2702'), { available: false });
        assert.deepEqual(await read('SSE.600000'), { available: false });
        await products.setSelected('tqsdk', 'another-user', 'CFFEX.MO', true);
        await products.setSelected('tqsdk', 'reader', 'CFFEX.MO', false);
        assert.deepEqual(await read(source), { available: false });
        await products.setSelected('tqsdk', 'reader', put, true);
        assert.deepEqual(await read(source), {
          available: true,
          asOf: minute + 60,
          call: null,
          put,
        });
        await store.write('tqsdk', [], [bar(source, 5200, minute + 60)]);
        assert.deepEqual(await read(source), {
          available: true,
          asOf: minute + 120,
          call: null,
          put,
          fallback: { put: { basis: 'recent', asOf: minute + 60 } },
        });
        await store.write('tqsdk', [], [bar(source, 5200, minute + 600)]);
        assert.deepEqual(await read(source), {
          available: true,
          asOf: minute + 660,
          call: null,
          put,
          fallback: { put: { basis: 'futures_strike', asOf: minute + 660 } },
        });
        const execution = (quantity: number) =>
          readOptionPreview(
            products,
            store,
            calculate,
            'reader',
            source,
            'time_value_third',
            new AbortController().signal,
            { time: minute + 665, quantity },
          );
        assert.equal((await execution(2)).waitingFor, 'SSE.000852');
        await store.write('tqsdk', [], [bar('SSE.000852', 5050, minute + 600)]);
        assert.deepEqual((await execution(2)).rejections?.put, {
          OPTION_MINUTE_MISSING: 1,
        });
        await store.write('tqsdk', [], [bar(put, 75, minute + 600)]);
        assert.deepEqual((await execution(3)).rejections?.put, {
          INSUFFICIENT_VOLUME: 1,
        });
        assert.equal((await execution(2)).put, put);
        const commodity = {
          ...live,
          symbol: 'SHFE.au2612C700',
          underlying: 'SHFE.au2612',
          optionRight: 'C' as const,
          strike: 700,
          volumeMultiple: 1000,
        };
        await state.saveCatalog('tqsdk', [commodity]);
        await products.setSelected('tqsdk', 'reader', commodity.symbol, true);
        await store.write(
          'tqsdk',
          [],
          [bar(commodity.underlying, 710), bar(commodity.symbol, 15)],
        );
        assert.deepEqual(await read(commodity.underlying), {
          available: true,
          asOf: minute + 60,
          call: commodity.symbol,
          put: null,
        });
      },
    );
    await t.test(
      'paper trading lists active futures and related options before global search results',
      async () => {
        const equity: Instrument = {
          ...live,
          kind: 'stock',
          symbol: 'SSE.600000',
          name: '浦发银行',
          assetClass: 'stock',
        };
        const future: Instrument = {
          ...live,
          kind: 'future',
          symbol: 'CFFEX.IM2703',
          underlying: '',
        };
        await state.saveCatalog('tqsdk', [
          equity,
          future,
          { ...future, symbol: 'CFFEX.IM2706' },
          { ...future, symbol: 'CFFEX.IF2703' },
          { ...future, symbol: 'DCE.i2701' },
          { ...future, symbol: 'DCE.j2701' },
          { ...future, kind: 'continuous', symbol: 'KQ.m@CFFEX.IM' },
        ]);
        const first = await paperInstruments(store, 'tqsdk', 'CFFEX.IM', '');
        assert.deepEqual(
          first.items.slice(0, 2).map((i) => i.symbol),
          ['CFFEX.IM2703', 'CFFEX.IM2706'],
        );
        assert.ok(first.nextCursor);
        const last = await paperInstruments(
          store,
          'tqsdk',
          'CFFEX.IM',
          '',
          first.nextCursor,
        );
        assert.equal(last.nextCursor, null);
        const symbols = [...first.items, ...last.items].map((i) => i.symbol);
        assert.equal(new Set(symbols).size, symbols.length);
        assert.ok(
          symbols.includes(live.symbol) && !symbols.includes(saved.symbol),
        );
        assert.ok(
          symbols.slice(2).every((symbol) => symbol.startsWith('CFFEX.MO')),
        );
        assert.deepEqual(
          (await paperInstruments(store, 'tqsdk', 'DCE.I', '')).items.map(
            (i) => i.symbol,
          ),
          ['DCE.i2701'],
        );
        assert.deepEqual(
          (await paperInstruments(store, 'tqsdk', 'SHFE.AU', '')).items.map(
            (i) => i.symbol,
          ),
          ['SHFE.au2612C700'],
        );
        assert.deepEqual(
          (await paperInstruments(store, 'tqsdk', 'CFFEX.IM', '浦发')).items,
          [equity],
        );
      },
    );
  },
);
