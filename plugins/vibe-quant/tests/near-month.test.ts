import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { supportsGex } from '../gex.js';
import { basisProduct } from '../rolling-basis.js';
import {
  continuousFamily,
  instrumentKindLabel,
  type Instrument,
  type Quote,
} from '../shared.js';
import { MarketStore } from '../server/clickhouse.js';
import { parseConfig } from '../server/config.js';
import { StateStore } from '../server/state-store.js';
import { StrategyFeed } from '../server/sdk/feed.js';
import { historicalInstrument, searchTerms } from '../server/symbols.js';
import { mainFutureSymbol } from '../server/paper-trading/main-future.js';
import type { PaperMarket } from '../server/paper-trading/orders.js';
import { indexOptionSeries } from '../option-families.js';

const near = 'NEAR@CFFEX.IM';
const main = 'KQ.m@CFFEX.IM';
const jan = 'CFFEX.IM2701';
const mar = 'CFFEX.IM2703';

test('near-month search and chart tools distinguish the local series from main and weighted indices', () => {
  assert.deepEqual(searchTerms(near), {
    term: near,
    continuous: true,
    near: true,
  });
  for (const q of ['IM主月', 'IM当月', 'IM近月', ' IM 近月连续 ', 'IM近月连']) {
    assert.deepEqual(searchTerms(q), {
      term: 'IM',
      continuous: true,
      near: true,
    });
  }
  const item = historicalInstrument(near);
  assert.equal(item.kind, 'continuous');
  assert.equal(item.exchange, 'CFFEX');
  assert.equal(item.product, 'IM');
  assert.equal(instrumentKindLabel(item), '近月');
  assert.equal(instrumentKindLabel(historicalInstrument(main)), '主连');
  assert.equal(continuousFamily(near), 'CFFEX.IM');
  assert.equal(continuousFamily('KQ.i@CFFEX.IM'), undefined);
  assert.equal(basisProduct(near), 'CFFEX.IM');
  assert.equal(supportsGex(near, ['tqsdk']), true);
});

test('near month resolves only fresh dated quotes of the same family, independently of the main', async () => {
  const now = 1797816900;
  let quote = { symbol: near, underlying: jan, time: now };
  const market = {
    config: { engine: 'tqsdk' },
    store: { quotes: async () => [quote] },
  } as unknown as PaperMarket;
  for (const [future, option] of [
    ['IM', 'MO'],
    ['IF', 'IO'],
    ['IH', 'HO'],
  ]) {
    const alias = 'NEAR@CFFEX.' + future;
    quote = {
      symbol: alias,
      underlying: 'CFFEX.' + future + '2701',
      time: now,
    };
    const source = await mainFutureSymbol(market, alias, now);
    assert.equal(source, quote.underlying);
    assert.equal(indexOptionSeries(source)?.option, option);
    assert.equal(indexOptionSeries(source)?.month, '2701');
  }
  for (const bad of [
    { symbol: main, underlying: mar, time: now },
    { symbol: near, underlying: jan, time: now - 91 },
    { symbol: near, underlying: jan, time: now + 3 },
    { symbol: near, underlying: main, time: now },
    { symbol: near, underlying: 'CFFEX.IH2701', time: now },
  ]) {
    quote = bad;
    await assert.rejects(
      mainFutureSymbol(market, near, now),
      /PAPER_UNTRADEABLE/,
    );
  }
});

test('a near-month feed includes only its observed contract and does not follow the main quote', () => {
  const feed = new StrategyFeed();
  const cursor = feed.cursor;
  const quotes = [
    { symbol: near, underlying: jan },
    { symbol: main, underlying: mar },
    { symbol: mar, underlying: '' },
    { symbol: jan, underlying: '' },
  ] as Quote[];
  feed.publish({ quotes, bars: [] });
  assert.deepEqual(feed.read(cursor, new Set([near]))?.batches[0].quotes, [
    quotes[0],
    quotes[3],
  ]);
});

test(
  'ClickHouse keeps the near-month watch, history and observed contracts independent through rollover',
  {
    skip: process.env.QUANT_INTEGRATION !== '1',
  },
  async (ctx) => {
    const config = parseConfig({
      engine: 'tqsdk',
      tqUser: 'fixture',
      tqPassword: 'fixture',
      clickhouseUrl: 'http://127.0.0.1:18124',
      clickhouseUser: 'test',
      clickhousePassword: 'test-only-local',
      clickhouseDatabase: 'quant_near_' + randomUUID().replaceAll('-', ''),
      maxSubscriptions: 5,
      flushSeconds: 1,
      pollSeconds: 5,
      historyBars: 100,
      beforeOpenMinutes: 5,
      afterCloseMinutes: 10,
    });
    const state = new StateStore(config);
    const store = new MarketStore(config);
    await state.request('CREATE DATABASE ' + config.clickhouseDatabase);
    ctx.after(() =>
      state.request('DROP DATABASE ' + config.clickhouseDatabase),
    );
    await state.initialize();
    await store.initialize();
    const continuous = (symbol: string, underlying: string): Instrument => ({
      symbol,
      underlying,
      kind: 'continuous',
      name: symbol === main ? '中证1000主连' : '中证1000近月连续',
      exchange: 'CFFEX',
      product: 'IM',
      expired: false,
      priceTick: 0.2,
    });
    await state.saveCatalog('tqsdk', [continuous(main, mar)]);
    await state.completeCatalog('tqsdk', [main], '2026-12-21');
    assert.equal(await state.catalogDay('tqsdk'), undefined);
    await state.saveCatalog('tqsdk', [continuous(near, jan)]);
    await state.completeCatalog('tqsdk', [main, near], '2026-12-21');
    assert.equal(await state.catalogDay('tqsdk'), '2026-12-21');
    const search = async (q: string) =>
      (await state.searchPage(['tqsdk'], q, 'all', undefined, true)).items.map(
        (item) => item.symbol,
      );
    assert.deepEqual(await search('IM主月'), [near]);
    assert.deepEqual(
      (await state.searchPage(['tqsdk'], near, 'future')).items.map(
        (x) => x.symbol,
      ),
      [near],
    );
    assert.deepEqual(await search('IM主连'), [main]);
    assert.deepEqual(await search('IM'), [main, near]);
    assert.equal(await state.setWatch('viewer', near, true, 'add'), 'ok');
    assert.deepEqual(await state.subscriptions('tqsdk'), [near]);
    const first = Date.parse('2026-12-21T10:00:00+08:00') / 1000;
    const write = async (
      symbol: string,
      underlying: string,
      time: number,
      price: number,
    ) => {
      await store.write(
        'tqsdk',
        [
          {
            symbol,
            underlying,
            time,
            last: price,
            preClose: price,
            high: price,
            low: price,
            open: price,
            amount: 0,
            volume: 1,
            openInterest: 1,
            bid: price,
            ask: price,
          },
        ],
        [
          {
            symbol,
            time,
            duration: 60,
            open: price,
            high: price,
            low: price,
            close: price,
            volume: 1,
          },
        ],
      );
    };
    await write(main, mar, first, 7000);
    await write(near, jan, first, 7100);
    await state.saveCatalog('tqsdk', [continuous(near, mar)]);
    await write(near, mar, first + 60, 7001);
    assert.deepEqual(
      (await state.watchlist('viewer', 'tqsdk')).map((item) => item.underlying),
      [mar],
    );
    assert.deepEqual(
      (await store.bars('tqsdk', near, 60, { before: first + 120 })).map(
        (bar) => bar.close,
      ),
      [7100, 7001],
    );
    assert.deepEqual(
      (await store.bars('tqsdk', main, 60, { before: first + 120 })).map(
        (bar) => bar.close,
      ),
      [7000],
    );
    assert.deepEqual(
      (await store.contractChanges('tqsdk', near, first, first + 120)).map(
        (change) => change.underlying,
      ),
      [jan, mar],
    );
    await state.completeCatalog('tqsdk', [main], '2027-01-16');
    assert.deepEqual(await search('IM近月'), [near]);
    assert.deepEqual(await search('IM主连'), [main]);
    assert.deepEqual(await state.subscriptions('tqsdk'), []);
  },
);
