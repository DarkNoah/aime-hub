import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultBasisReferences } from '../rolling-basis';
import { isNearIndex, type Bar, type Instrument, type Quote } from '../shared';
import { profileWindow } from '../volume-profile';
import type { MarketStore } from '../server/clickhouse';
import { attachBasisPreviousClose } from '../server/basis-previous-close';
import { nearIndexContract, nearIndexResolver } from '../server/near-index';
import { nearIndexProfile } from '../server/near-index-profile';
import { indexMinuteCloses } from '../server/near-index-spot';
import { readRollingBasis } from '../server/rolling-basis';
import type { QuantConfig } from '../server/config';
import { TradeService } from '../server/trades/service';
import type { TradeStore } from '../server/trades/store';
import { TradeCalendar } from '../server/trades/calendar';
import {
  DAY,
  midnight,
  TradeDataError,
  type TradeDay,
  type TradePrint,
} from '../server/trades/types';

const signal = new AbortController().signal;
const days = new TradeCalendar([
  '2024-02-08',
  '2024-02-19',
  '2024-02-20',
  '2026-06-18',
  '2026-06-22',
  '2026-06-23',
  '2026-12-16',
  '2026-12-17',
  '2026-12-18',
  '2026-12-21',
  '2026-12-22',
]);
const load = async () => days;
const friday = midnight('2026-12-18');
const monday = midnight('2026-12-21');
const open = 570 * 60,
  close = 900 * 60;
const im = 'NEAR@CFFEX.IM';
const dayQuery = {
  from: friday,
  to: monday + close,
  range: '1d' as const,
  rowSize: 30,
  valueAreaVolume: 70,
};
const snapshot = (symbol: string, date: string): TradeDay => ({
  symbol,
  date,
  isFinal: false,
  fetchedAt: midnight(date) + close + 1,
  source: 'tdx-exhq-history',
  sourceSymbol: symbol.split('.')[1],
  market: 47,
  trades: [569, 570, 690, 780, 900].map(
    (minute, i) =>
      ({
        time: midnight(date) + minute * 60,
        price: 100 + i,
        size: 2,
        side: 'buy',
      }) as TradePrint,
  ),
});

test('near index dates keep the actual delivery day through holiday delays and year rollover', async () => {
  for (const p of ['IM', 'IF', 'IH']) {
    const symbol = 'NEAR@CFFEX.' + p;
    assert.ok(isNearIndex(symbol));
    assert.equal(
      nearIndexContract(symbol, '2024-02-19', days),
      'CFFEX.' + p + '2402',
    );
    assert.equal(
      nearIndexContract(symbol, '2024-02-20', days),
      'CFFEX.' + p + '2403',
    );
    assert.equal(nearIndexContract(symbol, '2026-06-19', days), null);
    assert.equal(
      nearIndexContract(symbol, '2026-06-22', days),
      'CFFEX.' + p + '2606',
    );
    assert.equal(
      nearIndexContract(symbol, '2026-06-23', days),
      'CFFEX.' + p + '2607',
    );
    assert.equal(
      nearIndexContract(symbol, '2026-12-21', days),
      'CFFEX.' + p + '2701',
    );
  }
  for (const s of [
    'KQ.m@CFFEX.IM',
    'CFFEX.IF2701',
    'NEAR@SHFE.cu',
    'NEAR@CFFEX.IC',
  ])
    assert.equal(isNearIndex(s), false);
  const after = await nearIndexResolver(
    im,
    'CFFEX.IM2701',
    signal,
    friday + 19 * 3600,
    load,
  );
  assert.equal(after('2026-12-18'), 'CFFEX.IM2612');
  const offline = async () => {
    throw new Error('offline');
  };
  const current = await nearIndexResolver(
    im,
    'CFFEX.IM2701',
    signal,
    monday + open,
    offline,
  );
  assert.equal(current('2026-12-21'), 'CFFEX.IM2701');
  assert.equal(current('2026-12-18'), undefined);
});

test('profiles request only dated legs, keep the auction and both session closes, and exclude weekends', async (t) => {
  t.mock.method(Date, 'now', () => (monday + close + 1) * 1000);
  for (const p of ['IM', 'IH', 'IF']) {
    const seen: string[] = [];
    const reader = {
      readDay: async (s: string, d: string) => {
        seen.push(s);
        return snapshot(s, d);
      },
    };
    const symbol = 'NEAR@CFFEX.' + p;
    const data = await nearIndexProfile(
      symbol,
      dayQuery,
      reader,
      signal,
      'CFFEX.' + p + '2701',
      load,
    );
    assert.deepEqual(seen, ['CFFEX.' + p + '2701', 'CFFEX.' + p + '2612']);
    assert.deepEqual(
      data.segments.map((x) => x.contract),
      seen.reverse(),
    );
    assert.deepEqual(
      data.segments.map((x) => x.profile.total),
      [10, 10],
    );
    assert.deepEqual(data.warnings, []);
    const small = await nearIndexProfile(
      symbol,
      { ...dayQuery, to: friday + close, range: '5m' },
      reader,
      signal,
      undefined,
      load,
    );
    assert.deepEqual(
      small.segments.map((x) => x.profile.total),
      [4, 2, 2, 2],
    );
    assert.equal(small.segments[0].start, friday + open);
    assert.equal(small.segments.at(-1)?.end, friday + close);
  }
  assert.equal(
    profileWindow(
      friday + open,
      friday + close,
      DAY,
      friday + close,
      false,
      true,
    ).to,
    friday + close,
  );
  assert.equal(
    profileWindow(
      friday + open,
      friday + close,
      DAY,
      friday + open,
      false,
      true,
    ).to,
    friday,
  );
});

test('missing or partial prints and multi-day rolls leave holes with a reason', async (t) => {
  t.mock.method(Date, 'now', () => (monday + close + 1) * 1000);
  const reader = {
    readDay: async (s: string, d: string) => {
      if (d === '2026-12-18') throw new TradeDataError('已到期合约无分笔返回');
      return snapshot(s, d);
    },
  };
  const data = await nearIndexProfile(
    im,
    dayQuery,
    reader,
    signal,
    undefined,
    load,
  );
  assert.deepEqual(
    data.segments.map((s) => s.start),
    [monday],
  );
  assert.match(data.warnings.join(' '), /已到期合约无分笔返回/);
  const partial = await nearIndexProfile(
    im,
    { ...dayQuery, to: friday + close },
    {
      readDay: async (s, d) => ({
        ...snapshot(s, d),
        fetchedAt: friday + close - 1,
      }),
    },
    signal,
    undefined,
    load,
  );
  assert.equal(partial.segments.length, 0);
  assert.match(partial.warnings.join(' '), /留空/);
  const roll = await nearIndexProfile(
    im,
    {
      ...dayQuery,
      from: midnight('2026-06-21'),
      to: midnight('2026-06-24'),
      range: '5d',
    },
    { readDay: async (s, d) => snapshot(s, d) },
    signal,
    undefined,
    load,
  );
  assert.equal(roll.segments.length, 0);
  assert.match(roll.warnings.join(' '), /换月/);
});

const row = (time: number, close: number) =>
  ({ time, close, high: close + 1, low: close - 1 }) as Bar;
const item = (symbol: string) =>
  ({
    symbol,
    underlying: symbol.slice(5) + '2701',
    priceTick: 0.2,
  }) as Instrument;
const query = {
  from: friday + open,
  to: friday + open + 120,
  minutes: 1,
  live: '0' as const,
};
test('near basis prefers same-minute dated bars and uses only unadjusted near bars for gaps', async () => {
  for (const p of ['IM', 'IF', 'IH']) {
    const family = 'CFFEX.' + p,
      symbol = 'NEAR@' + family;
    const spot = defaultBasisReferences[family],
      start = query.from;
    const store = {
      bars: async (_: string, s: string) =>
        s === spot
          ? [row(start, 100), row(start + 60, 100), row(start + 120, 100)]
          : s === family + '2612'
            ? [row(start, 99)]
            : s === symbol
              ? [row(start, 97), row(start + 60, 98)]
              : [],
    } as unknown as MarketStore;
    const data = await readRollingBasis(
      store,
      'tqsdk',
      item(symbol),
      spot,
      { ...query, symbol },
      signal,
      monday,
      'tqsdk',
      load,
    );
    assert.deepEqual(
      data.map((p) => [p.contract, p.rate]),
      [
        [family + '2612', 1],
        [family + '2612', 2],
      ],
    );
  }
});

test('historical index closes recover missing spot minutes only and suppress signals needing high/low', async () => {
  const start = query.from,
    spot = 'SSE.000852';
  const store = {
    bars: async (_: string, s: string) =>
      s === spot
        ? [row(start, 100)]
        : s === im
          ? [row(start, 99), row(start + 60, 98), row(start + 120, 97)]
          : [],
    nearIndexSpot: {
      read: async () =>
        new Map([
          [start, 200],
          [start + 60, 100],
        ]),
    },
  } as unknown as MarketStore;
  const data = await readRollingBasis(
    store,
    'tqsdk',
    item(im),
    spot,
    { ...query, symbol: im },
    signal,
    monday,
    'tqsdk',
    load,
  );
  assert.deepEqual(
    data.map((p) => p.rate),
    [1, 2],
  );
  assert.equal(data[0].spotCloseOnly, undefined);
  assert.equal(data[1].spotCloseOnly, true);
  assert.equal(data[1].changeBp, 100);
  assert.equal(data[1].signal, undefined);
});

test('live near prices require fresh, consistent quotes, never promoting another product or a stale quote', async () => {
  const current = monday + open,
    spot = 'SSE.000852';
  const quote = (symbol: string, last: number, underlying = '') =>
    ({ symbol, time: current + 1, last, underlying }) as Quote;
  const near = quote(im, 99, 'CFFEX.IM2701'),
    cash = quote(spot, 100);
  const store = {
    bars: async () => [],
    quotes: async (_: string, names: string[]) =>
      [near, cash].filter((q) => names.includes(q.symbol)),
  } as unknown as MarketStore;
  const read = () =>
    readRollingBasis(
      store,
      'tqsdk',
      item(im),
      spot,
      { ...query, symbol: im, from: current, to: current, live: '1' },
      signal,
      current + 3,
      'tqsdk',
      load,
    );
  assert.equal((await read())[0].provisional, true);
  near.underlying = 'CFFEX.IH2701';
  assert.deepEqual(await read(), []);
  near.underlying = 'CFFEX.IM2701';
  near.time = current - 60;
  assert.deepEqual(await read(), []);
});

test('TDX index history decodes signed previous-minute deltas and stamps the start of each candle', () => {
  const items = Array.from({ length: 240 }, (_, i) => {
    const minute = (i < 120 ? 571 : 661) + i;
    return {
      time: new Date(minute * 60000).toISOString().slice(11, 16),
      price: 4006840 + (i === 1 ? 880 : i === 2 ? -450 : 0),
    };
  });
  const result = indexMinuteCloses('2026-12-18', items)!;
  assert.equal(result.get(friday + open), 4006.84);
  assert.equal(result.get(friday + open + 120), 4007.27);
  assert.equal(result.get(friday + 13 * 3600), 4007.27);
  assert.equal(result.has(friday + 690 * 60), false);
  assert.equal(indexMinuteCloses('2026-12-18', items.slice(1)), undefined);
});

test('prior closes can use the same near leg but cannot jump from December to January', async () => {
  const spot = 'SSE.000852';
  const resolve = await nearIndexResolver(
    im,
    'CFFEX.IM2701',
    signal,
    monday + open,
    load,
  );
  const store = {
    bars: async (
      _: string,
      s: string,
      duration: number,
      { after }: { after: number },
    ) => (s === im && duration === 60 ? [row(after + 1, 98)] : []),
    nearIndexSpot: {
      read: async (_: string, date: string) =>
        new Map([[midnight(date) + close - 60, 100]]),
    },
  } as unknown as MarketStore;
  const points: import('../rolling-basis').BasisMinute[] = [
    { time: friday + open, contract: 'CFFEX.IM2612', rate: 1 },
    { time: monday + open, contract: 'CFFEX.IM2701', rate: 1 },
  ];
  await attachBasisPreviousClose(
    points,
    store,
    'tqsdk',
    spot,
    signal,
    load,
    'tqsdk',
    { symbol: im, contract: resolve },
  );
  assert.deepEqual(points[0].previousClose, {
    date: '2026-12-17',
    basis: 2,
    rate: 2,
  });
  assert.equal(points[1].previousClose, undefined);
});

test('a post-close near snapshot remains readable after contract expiry without refreshing the provider', async (t) => {
  t.mock.method(Date, 'now', () => (monday + close + 1) * 1000);
  const saved = snapshot('CFFEX.IM2612', '2026-12-18');
  const store = {
    readDay: async (_: string, date: string) =>
      date === saved.date ? saved : undefined,
  } as unknown as TradeStore;
  const service = new TradeService(
    { clickhouseReadOnly: false } as QuantConfig,
    store,
    {
      readDay: async () => {
        throw new Error('unexpected provider request');
      },
    },
  );
  assert.equal(
    await service.readDay(saved.symbol, saved.date, signal, {
      sessionClose: friday + close,
    }),
    saved,
  );
  await assert.rejects(
    service.readDay(saved.symbol, '2026-12-17', signal, { savedOnly: true }),
    /已保存/,
  );
});
