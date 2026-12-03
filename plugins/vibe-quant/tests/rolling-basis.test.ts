import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  basisChangeLabel,
  basisProduct,
  basisWarmupStart,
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

test('a trading-minute window resets on a missing minute or roll, and six scenarios use spot movement', () => {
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

const at = (clock: string) =>
  Date.parse('2026-12-03T' + clock + ':00+08:00') / 1000;

test('a 60-minute IM window matches on full, incremental and live reads across lunch', async () => {
  const times = [
    ...Array.from({ length: 120 }, (_, i) => at('09:30') + i * 60),
    at('13:00'),
  ];
  const history = (name: string) =>
    times.map((time, i) => ({
      ...bar(name, 0, name === spot ? 1000 : 980 + 0.1 * i),
      time,
    }));
  const quotes = [symbol, spot].map((name) => ({
    ...quote(name, 0, history(name).at(-1)!.close),
    time: at('13:00') + 5,
  }));
  const store = {
    bars: async (
      _engine: string,
      s: string,
      _duration: number,
      bounds: { after: number; before: number },
    ) =>
      history(s).filter((b) => b.time > bounds.after && b.time < bounds.before),
    quotes: async () => quotes,
  } as unknown as MarketStore;
  const read = (from: number, live = false) =>
    readRollingBasis(
      store,
      'tqsdk',
      item(symbol),
      spot,
      {
        symbol,
        minutes: 60,
        from,
        to: at('13:00'),
        live: live ? '1' : '0',
      },
      signal,
      at('13:00') + (live ? 10 : 60),
    );
  const full = await read(times[0]);
  const end = full.at(-1)!;
  closeTo(end.mean, 1.095);
  closeTo(end.changeBp, -60);
  assert.equal(end.previousTime, at('11:29'));
  for (const from of [at('12:58'), at('13:00')]) {
    const page = await read(from);
    assert.equal(page.length, 1);
    const { mean, ...values } = page[0];
    closeTo(mean, end.mean!);
    assert.deepEqual({ ...values, mean: end.mean }, end);
  }
  const liveRows = await read(times[0], true);
  assert.deepEqual(liveRows.at(-1), { ...end, provisional: true });

  const bars = history(symbol);
  const args = { minutes: 60, annotation: 'icon' };
  const context = (rows: BasisMinute[]) => ({
    basis: new Map(rows.map((p) => [p.time, p])),
  });
  const plots = rollingBasisIndicator.render(bars, args, context(full));
  for (const line of plots)
    assert.notEqual(line.data.at(-2)?.color, 'transparent');
  const livePlots = rollingBasisIndicator.render(bars, args, context(liveRows));
  for (const id of ['rate-live', 'mean-live'])
    assert.deepEqual(
      livePlots.find((p) => p.id === id)?.data.map((p) => p.time),
      [at('11:29'), at('13:00')],
    );
  const [histogram] = rollingBasisIndicator.companionPane!.render(
    bars,
    args,
    context(full),
  );
  closeTo(histogram.data.at(-1)!.value, 60);
  const overlay = rollingBasisIndicator.renderOverlay!(
    bars.slice(-2),
    args,
    60,
    context(full),
  );
  assert.deepEqual(
    overlay.drawings.map((d) => d.from),
    [1],
  );
});

test('only exact scheduled intraday recesses connect, with both boundary bars in the same contract run', () => {
  const copper = 'SHFE.cu2701';
  const connected = (
    contract: string,
    before: string,
    after: string,
    run = 1,
    days = 0,
  ) => {
    const pair = {
      contract,
      contractRun: 1,
      future: 99,
      spot: 100,
      high: 100,
      low: 100,
    };
    return (
      rollingBasis(
        [
          { ...pair, time: at(before) },
          { ...pair, time: at(after) + days * 86400, contractRun: run },
        ],
        2,
        0.2,
      )[1].mean !== undefined
    );
  };
  assert.equal(connected(copper, '10:14', '10:30'), true);
  assert.equal(connected(copper, '11:29', '13:30'), true);
  assert.equal(connected(symbol, '10:14', '10:30'), false);
  assert.equal(connected('OTHER.xx2701', '11:29', '13:00'), false);
  assert.equal(connected(symbol, '11:28', '13:00'), false);
  assert.equal(connected(symbol, '11:29', '13:01'), false);
  assert.equal(connected(symbol, '11:29', '13:00', 3), false);
  assert.equal(connected(symbol, '11:29', '13:00', 1, 1), false);
  assert.equal(connected(symbol, '14:59', '09:30', 1, 1), false);
  assert.equal(basisWarmupStart('KQ.m@SHFE.cu', at('13:30'), 120), at('09:15'));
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
        previousTime: i === 0 || i === 5 ? undefined : bars[i - 1].time,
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

    const reopen = at('13:00');
    const reopenQuery = {
      symbol: main,
      minutes: 60,
      from: reopen,
      to: reopen,
      live: '0' as const,
    };
    const readReopen = () =>
      readRollingBasis(
        store,
        'tqsdk',
        item(main),
        spot,
        reopenQuery,
        signal,
        reopen + 60,
      );
    const times = [
      ...Array.from({ length: 60 }, (_, i) => at('10:30') + i * 60),
      reopen,
    ];
    const mapping = (time: number, underlying: string) => ({
      ...quote(main, 0, 990, underlying),
      time,
    });
    await store.write(
      'tqsdk',
      [mapping(at('09:30'), symbol)],
      times.flatMap((time) =>
        [spot, symbol].map((name) => ({
          ...bar(name, 0, name === spot ? 1000 : 990),
          time,
        })),
      ),
    );
    const [joined] = await readReopen();
    closeTo(joined.mean, 1);
    closeTo(joined.changeBp, 0);
    assert.equal(joined.previousTime, at('11:29'));
    await store.write(
      'tqsdk',
      [mapping(at('11:45'), next), mapping(at('12:30'), symbol)],
      [],
    );
    const [rolled] = await readReopen();
    assert.equal(rolled.contract, joined.contract);
    assert.equal(rolled.mean, undefined);
    assert.equal(rolled.previousTime, undefined);
  },
);
