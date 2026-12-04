import assert from 'node:assert/strict';
import test from 'node:test';
import { footprintWindows } from '../footprint';
import type { SeriesAttachedParameter } from 'lightweight-charts';
import { drawFootprintBubbles } from '../web/indicators/main/footprint/draw';
import { footprintQuery, readFootprint } from '../server/footprint';
import { TradeCalendar } from '../server/trades/calendar';
import {
  TradeDataError,
  dateAt,
  midnight,
  type TradePrint,
} from '../server/trades/types';
import type { TradeReader } from '../server/trades/service';
import type { ClickHouseClient } from '../server/clickhouse-client';
import { MONTH_DURATION } from '../shared';

const t = midnight('2026-12-03') + 10 * 3600;
const store = {} as ClickHouseClient;
const signal = new AbortController().signal;
function print(
  time: number,
  price: number,
  size: number,
  side: TradePrint['side'],
): TradePrint {
  return {
    time,
    price,
    size,
    side,
    precision: 'second',
    direction: 0,
    openInterestChange: null,
    nature: null,
    natureName: '',
  };
}
function reader(rows: TradePrint[], missing?: string): TradeReader {
  return {
    async readDay(symbol, date) {
      if (date === missing) throw new TradeDataError('missing');
      return {
        symbol,
        date,
        source: 'tdx-exhq-history',
        sourceSymbol: symbol,
        market: 47,
        isFinal: true,
        fetchedAt: t + 86400,
        trades: rows.filter((p) => dateAt(p.time) === date),
      };
    },
  };
}

test('footprints follow actual bar starts, exact prices, repeated prints and exclusive ends', async () => {
  const trades = reader([
    print(t - 1, 50, 500, 'buy'),
    print(t, 50.002, 2, 'sell'),
    print(t, 50.002, 2, 'sell'),
    print(t + 1, 50.002, 3, 'buy'),
    print(t + 2, 50.001, 4, 'unknown'),
    print(t + 60, 50.002, 7, 'sell'),
    print(t + 125, 50.001, 300, 'buy'),
    print(t + 300, 50.001, 9, 'buy'),
    print(t + 359, 50.001, 8, 'buy'),
  ]);
  const data = await readFootprint(
    store,
    'SSE.510300',
    [t, t + 60, t + 300],
    60,
    trades,
    signal,
    t + 350,
  );
  assert.deepEqual(data, {
    bars: [
      {
        time: t,
        levels: [
          { price: 50.001, sell: 0, buy: 0, unknown: 4 },
          { price: 50.002, sell: 4, buy: 3, unknown: 0 },
        ],
      },
      {
        time: t + 60,
        levels: [{ price: 50.002, sell: 7, buy: 0, unknown: 0 }],
      },
      {
        time: t + 300,
        levels: [{ price: 50.001, sell: 0, buy: 9, unknown: 0 }],
      },
    ],
    warnings: [],
  });
});

test('daily and monthly night sessions use trading dates, and incomplete candles are omitted', async () => {
  const friday = midnight('2026-07-31'),
    monday = midnight('2026-08-03');
  const calendar = async () =>
    new TradeCalendar([
      '2026-07-30',
      '2026-07-31',
      '2026-08-03',
      '2026-09-01',
      '2026-09-02',
    ]);
  const rows = [
    print(friday + 14 * 3600, 20, 100, 'buy'),
    print(friday + 21 * 3600, 20, 5, 'sell'),
    print(friday + 25 * 3600, 20, 4, 'unknown'),
    print(monday + 10 * 3600, 20, 2, 'buy'),
    print(monday + 21 * 3600, 20, 200, 'buy'),
  ];
  for (const [start, duration] of [
    [monday, 86400],
    [midnight('2026-08-01'), MONTH_DURATION],
  ]) {
    const data = await readFootprint(
      store,
      'SHFE.au2612',
      [start],
      duration,
      reader(rows),
      signal,
      monday + 16 * 3600,
      calendar,
    );
    assert.deepEqual(data.bars, [
      { time: start, levels: [{ price: 20, sell: 5, buy: 2, unknown: 4 }] },
    ]);
    const partial = await readFootprint(
      store,
      'SHFE.au2612',
      [start],
      duration,
      reader(rows, '2026-08-01'),
      signal,
      monday + 16 * 3600,
      calendar,
    );
    assert.deepEqual(partial.bars, []);
    assert.ok(partial.warnings.length);
  }
});

test('continuous candles stay with the observed contract and skip unmapped trades or a roll', async () => {
  const db = {
    table: () => 'quotes',
    rows: async () => [
      { from: t, to: t + 119, underlying: 'CFFEX.IM2612' },
      { from: t + 121, to: t + 179, underlying: 'CFFEX.IM2701' },
      { from: t + 221, to: t + 239, underlying: 'CFFEX.IM2701' },
    ],
  } as unknown as ClickHouseClient;
  const trades = reader([
    print(t, 20, 3, 'buy'),
    print(t + 120, 30, 9, 'sell'),
    print(t + 210, 40, 6, 'sell'),
  ]);
  const data = await readFootprint(
    db,
    'KQ.m@CFFEX.IM',
    [t, t + 90, t + 180],
    60,
    trades,
    signal,
    t + 250,
  );
  assert.deepEqual(data.bars, [
    { time: t, levels: [{ price: 20, sell: 0, buy: 3, unknown: 0 }] },
  ]);
  assert.ok(data.warnings.length);
});

test('fetching only a missing candle retains the next chart candle boundary', async () => {
  const trades = reader([
    print(t + 15, 20, 3, 'buy'),
    print(t + 45, 20, 7, 'sell'),
  ]);
  const result = await readFootprint(
    store,
    'CFFEX.IM2612',
    [t],
    60,
    trades,
    signal,
    t + 60,
    undefined,
    [t + 30],
  );
  assert.deepEqual(result.bars, [
    { time: t, levels: [{ price: 20, buy: 3, sell: 0, unknown: 0 }] },
  ]);
  for (const ends of [[], [t], [t + 61]])
    assert.equal(
      footprintQuery.safeParse({ duration: 60, starts: [t], ends }).success,
      false,
    );
});

test('unsupported instruments, aborted requests and invalid windows avoid trade reads', async () => {
  const trades: TradeReader = {
    readDay: async () => {
      throw Error('unexpected read');
    },
  };
  const result = await readFootprint(
    store,
    'SSE.000852',
    [t],
    60,
    trades,
    signal,
  );
  assert.deepEqual(result.bars, []);
  assert.ok(result.warnings[0].includes('指数'));
  await assert.rejects(
    readFootprint(store, 'CFFEX.IM2612', [t], 60, trades, AbortSignal.abort()),
    { name: 'AbortError' },
  );
  for (const starts of [[], [t, t], [t, t - 1], [t, t + 15 * 86400]])
    assert.equal(
      footprintQuery.safeParse({ starts, duration: 60 }).success,
      false,
    );
});

test('bubble area follows side volume even on narrow candles, with independent buy and sell thresholds', () => {
  const ctx = {
    beginPath() {},
    moveTo() {},
    arc() {},
    setLineDash() {},
    fill() {},
    stroke() {},
  } as unknown as CanvasRenderingContext2D;
  const host = {
    chart: {
      timeScale: () => ({
        options: () => ({ barSpacing: 5 }),
        logicalToCoordinate: () => 100,
      }),
    },
    series: { priceToCoordinate: () => 50 },
  } as unknown as SeriesAttachedParameter;
  const layer = {
    columns: [
      {
        index: 0,
        time: t,
        levels: [{ price: 101.2, sell: 25, buy: 100, unknown: 1000 }],
      },
    ],
    diameter: 56,
    minimum: 1,
    numbers: false,
  };
  const [sell, buy] = drawFootprintBubbles(ctx, host, layer, 400, 120);
  assert.deepEqual([sell.size, buy.size], [25, 100]);
  assert.ok(sell.x < buy.x);
  assert.equal(buy.radius, 28);
  assert.equal(buy.radius ** 2 / sell.radius ** 2, 4);
  assert.deepEqual(
    drawFootprintBubbles(ctx, host, { ...layer, minimum: 26 }, 400, 120).map(
      (b) => b.size,
    ),
    [100],
  );
});

test('viewport paging keeps every visible candle, including calendar months', () => {
  const times = Array.from({ length: 725 }, (_, i) => t + i * 60);
  for (const duration of [60, MONTH_DURATION]) {
    const windows = footprintWindows(times, duration);
    assert.deepEqual(windows.reverse().flat(), times);
    assert.ok(
      windows.every(
        (starts) => footprintQuery.safeParse({ duration, starts }).success,
      ),
    );
  }
});
