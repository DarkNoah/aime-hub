import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  basisChangeLabel,
  basisProduct,
  parseBasisReferences,
  rollingBasis,
  type BasisMinute,
} from '../rolling-basis';
import { basisQuery, readRollingBasis } from '../server/rolling-basis';
import { MarketStore } from '../server/clickhouse';
import { parseConfig } from '../server/config';
import { rollingBasisIndicator } from '../web/indicators/sub/rolling-basis';
import type { Bar, Instrument, Quote } from '../shared';

const t = 1800000000;
const symbol = 'CFFEX.IM2612';
const spot = 'SSE.000852';
const next = 'CFFEX.IM2701';
const main = 'KQ.m@CFFEX.IM';
const item = (s: string) =>
  ({
    symbol: s,
    kind: s === main ? 'continuous' : 'future',
    priceTick: 0.2,
  }) as Instrument;
const bar = (symbol: string, i: number, close: number): Bar => ({
  symbol,
  time: t + i * 60,
  duration: 60,
  open: close,
  low: close - 0.1,
  high: close + 0.1,
  close,
  volume: 1,
});
const quote = (
  symbol: string,
  i: number,
  price: number,
  underlying = '',
): Quote => ({ symbol, underlying, time: t + i, last: price }) as Quote;
const closeTo = (a: number | undefined, b: number) =>
  assert.ok(a != null && Math.abs(a - b) < 1e-8, String(a) + ' != ' + b);
const query = (
  symbol: string,
  from: number,
  to: number,
  minutes = 2,
  live = '0',
) =>
  basisQuery.parse({
    symbol,
    from: t + from * 60,
    to: t + to * 60,
    minutes,
    live,
  });
const signal = new AbortController().signal;

test('spot references cover the four stock index futures and explicit commodity pairs only', () => {
  const refs = parseBasisReferences('SHFE.cu = SPOT.CU\nCFFEX.IM=ALT.1000');
  for (const [sym, reference] of [
    [symbol, 'ALT.1000'],
    [main, 'ALT.1000'],
    ['CFFEX.IC2703', 'SSE.000905'],
    ['CFFEX.IF2701', 'SSE.000300'],
    ['CFFEX.IH2701', 'SSE.000016'],
    ['SHFE.cu2701', 'SPOT.CU'],
    ['KQ.m@SHFE.cu', 'SPOT.CU'],
  ]) {
    assert.equal(refs[basisProduct(sym)!], reference);
  }
  for (const s of ['SSE.000852', 'CFFEX.MO2701-C-6000', 'KQ.i@SHFE.cu'])
    assert.equal(basisProduct(s), null);
  assert.throws(() => parseBasisReferences('SHFE.cu:SPOT.CU'));
  assert.equal(refs[basisProduct('SHFE.au2701')!], undefined);
});

test('a real time window never crosses a missing minute or roll, and six scenarios use spot movement', () => {
  for (const slope of [-2, 0, 2])
    for (const sign of [-1, 1]) {
      const pairs = Array.from({ length: 8 }, (_, i) => {
        const s = 1000 + i * slope;
        return {
          time: t + i * 60,
          contract: symbol,
          spot: s,
          future: s * (1 - (0.5 + i * sign * 0.05) / 100),
          high: s + 0.1,
          low: s - 0.1,
        };
      });
      const out = rollingBasis(pairs, 3, 0.2);
      const last = out.at(-1)!;
      closeTo(last.changeBp, sign * 15);
      closeTo(last.mean, (out[5].rate + out[6].rate + out[7].rate) / 3);
      const texts =
        slope < 0
          ? ['关注止跌反弹', '下跌得到期货确认']
          : slope > 0
            ? ['上涨得到期货确认', '警惕上涨乏力']
            : ['关注向上突破', '关注向下突破'];
      assert.equal(last.signal, texts[sign > 0 ? 1 : 0]);
      const gap = rollingBasis(
        [...pairs.slice(0, 4), ...pairs.slice(5)],
        3,
        0.2,
      );
      assert.equal(gap[4].mean, undefined);
      assert.equal(gap[6].changeBp, undefined);
      pairs[7].contract = next;
      assert.equal(rollingBasis(pairs, 3, 0.2).at(-1)?.mean, undefined);
    }
  const point = (rate: number, changeBp: number) =>
    ({ rate, changeBp }) as BasisMinute;
  assert.match(basisChangeLabel(point(0.38, -12)), /贴水收敛 12.00 bp/);
  assert.match(basisChangeLabel(point(-0.1, -15)), /贴水转升水/);
  assert.match(basisChangeLabel(point(0.01, 2)), /升水转贴水/);
  assert.match(basisChangeLabel(point(-0.18, -8)), /升水扩大/);
});

test('live estimates require fresh quotes from the same minute; confirmed marks ignore estimates and gaps', async () => {
  let stamp = 10;
  const store = {
    bars: async () => [],
    quotes: async () => [quote(symbol, 10, 99), quote(spot, stamp, 100)],
  } as unknown as MarketStore;
  const read = () =>
    readRollingBasis(
      store,
      'tqsdk',
      item(symbol),
      spot,
      query(symbol, 0, 0, 1, '1'),
      signal,
      t + 12,
    );
  assert.equal((await read())[0]?.provisional, true);
  stamp = 3;
  assert.deepEqual(await read(), []);
  stamp = -1;
  assert.deepEqual(await read(), []);
  const bars = Array.from({ length: 8 }, (_, i) => bar(symbol, i, 100));
  const points = new Map(
    bars.map((b, i) => [
      b.time,
      {
        time: b.time,
        contract: i < 5 ? symbol : next,
        rate: i / 10,
        mean: i / 10,
        signal: '关注止跌反弹' as const,
        provisional: i === 7,
      },
    ]),
  );
  points.delete(bars[3].time);
  const args = { minutes: 1, annotation: 'icon' },
    context = { basis: points };
  const plots = rollingBasisIndicator.render(bars, args, context);
  assert.equal(
    plots[0].data.find((p) => p.time === bars[2].time)?.color,
    'transparent',
  );
  assert.equal(
    plots[0].data.find((p) => p.time === bars[4].time)?.color,
    'transparent',
  );
  assert.equal(plots.find((p) => p.id === 'rate-live')?.dashed, true);
  assert.deepEqual(
    rollingBasisIndicator.renderOverlay!(bars, args, 60, context).drawings.map(
      (d) => d.from,
    ),
    [1, 6],
  );
  for (const style of ['off', 'icon', 'text']) {
    const overlay = rollingBasisIndicator.renderOverlay!(
      bars,
      { ...args, annotation: style },
      60,
      context,
    );
    assert.deepEqual(
      overlay.drawings.map((d) => d.kind),
      style === 'off'
        ? []
        : Array(2).fill(style === 'text' ? 'label' : 'marker'),
    );
    assert.ok(
      overlay.drawings.every((d) =>
        style === 'text'
          ? d.avoidOverlap && d.text === '关注止跌反弹'
          : !d.text,
      ),
    );
  }
  const levels: BasisMinute[] = [-4, 3, 0].map((changeBp, i) => ({
    time: bars[i].time,
    contract: symbol,
    rate: 0.4,
    changeBp,
  }));
  const [histogram] = rollingBasisIndicator.companionPane!.render(bars, args, {
    basis: new Map(levels.map((p) => [p.time, p])),
  });
  assert.equal(histogram.type, 'histogram');
  assert.deepEqual(
    histogram.data.map((p) => p.value),
    [4, -3, 0, undefined, undefined, undefined, undefined, undefined],
  );
  assert.notEqual(histogram.data[0].color, histogram.data[1].color);
});

test(
  'ClickHouse pairs actual month prices, warms the requested range and skips intraminute rolls',
  { skip: process.env.QUANT_INTEGRATION !== '1' },
  async (ctx) => {
    const config = parseConfig({
      engine: 'tqsdk',
      tqUser: 'fixture',
      tqPassword: 'fixture',
      clickhouseUrl: 'http://127.0.0.1:18124',
      clickhouseUser: 'test',
      clickhousePassword: 'test-only-local',
      clickhouseDatabase: 'quant_basis_' + randomUUID().replaceAll('-', ''),
      maxSubscriptions: 5,
      flushSeconds: 1,
      pollSeconds: 5,
      historyBars: 100,
      beforeOpenMinutes: 5,
      afterCloseMinutes: 10,
    });
    const store = new MarketStore(config);
    await store.request('CREATE DATABASE ' + config.clickhouseDatabase);
    ctx.after(() =>
      store.request('DROP DATABASE ' + config.clickhouseDatabase),
    );
    await store.initialize();
    const data = Array.from({ length: 9 }, (_, i) => [
      bar(spot, i, 1000),
      bar(main, i, 985),
      bar(symbol, i, 990 + i * 0.25),
      bar(next, i, 970),
    ])
      .flat()
      .filter((b) => b.symbol !== spot || b.time !== t + 6 * 60);
    await store.write(
      'tqsdk',
      [quote(main, -1, 990, symbol), quote(main, 3 * 60 + 20, 970, next)],
      data,
    );
    const read = (s: string, first: number, last: number) =>
      readRollingBasis(
        store,
        'tqsdk',
        item(s),
        spot,
        query(s, first, last),
        signal,
        t + 1800,
      );
    const fixed = await read(symbol, 2, 8);
    closeTo(fixed[0].rate, 0.95);
    closeTo(fixed[0].changeBp, -5);
    const rows = await read(main, 1, 8);
    assert.deepEqual(
      rows.map((p) => (p.time - t) / 60),
      [1, 2, 4, 5, 7, 8],
    );
    assert.equal(rows[2].contract, next);
    closeTo(rows[2].rate, 3);
    assert.equal(rows[2].mean, undefined);
    assert.equal(rows[4].mean, undefined);
    const overlay = new MarketStore({ ...config, clickhouseReadOnly: true });
    await overlay.write('tqsdk', [quote(main, 7 * 60, 990, symbol)], []);
    const revisions = await readRollingBasis(
      overlay,
      'tqsdk',
      item(main),
      spot,
      query(main, 7, 8),
      signal,
      t + 1800,
    );
    assert.deepEqual(
      revisions.map((r) => r.contract),
      [symbol, symbol],
    );
  },
);
