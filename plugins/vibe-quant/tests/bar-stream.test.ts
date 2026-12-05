import assert from 'node:assert/strict';
import test from 'node:test';
import { BarFeed, streamBars } from '../server/bar-stream.js';
import type { Bar } from '../shared.js';
import type { MarketStore } from '../server/clickhouse.js';
import { latestChartBars, readChartBars } from '../server/market-bars.js';

const symbol = 'BINANCE.BTCUSDT';
function candle(time: number, price: number, volume = 1): Bar {
  return {
    symbol,
    duration: 60,
    time,
    open: price,
    high: price,
    low: price,
    close: price,
    volume,
  };
}
function stream(bars: MarketStore['bars'], duration = 60, pending: Bar[] = []) {
  const feed = new BarFeed(),
    abort = new AbortController();
  const reader = streamBars({
    feed,
    signal: abort.signal,
    engine: 'binance',
    symbol,
    duration,
    limit: 1000,
    store: { bars },
    pending: () => pending,
    daily: false,
    check: async () => {},
  }).body!.getReader();
  async function event(name: string) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    const [type, data] = new TextDecoder().decode(chunk.value).split('\n');
    assert.equal(type, 'event: ' + name);
    return JSON.parse(data.slice(6)) as { bars: Bar[]; daily: Bar[] };
  }
  return { feed, abort, reader, event };
}

test('stream includes preconnect backlog, updates racing the history read and later unpersisted bars', async () => {
  const history = Promise.withResolvers<Bar[]>();
  let reads = 0;
  const s = stream(
    async () => {
      reads++;
      return history.promise;
    },
    60,
    [candle(60, 2)],
  );
  try {
    await s.event('connected');
    s.feed.publish([candle(60, 3), candle(120, 4)]);
    assert.deepEqual((await s.event('bars')).bars, [candle(120, 4)]);
    history.resolve([candle(60, 1)]);
    assert.deepEqual((await s.event('snapshot')).bars, [
      candle(60, 3),
      candle(120, 4),
    ]);
    const row = candle(120, 5);
    s.feed.publish([{ ...row, symbol: 'OTHER' }, row], 123456);
    assert.deepEqual((await s.event('bars')).bars, [{ ...row, sourceEventAtMs: 123456 }]);
    assert.equal(row.sourceEventAtMs, undefined);
    assert.equal(reads, 1);
    s.feed.close();
    assert.equal((await s.reader.read()).done, true);
  } finally {
    s.abort.abort();
  }
});

test('derived bars seed once, replace the unfinished source bar and roll over without a database read', async () => {
  let reads = 0;
  const s = stream(async (_engine, _symbol, duration) => {
    reads++;
    return duration === 60
      ? [candle(180, 2, 3), candle(240, 3, 4)]
      : [{ ...candle(180, 2, 7), duration: 180 }];
  }, 180);
  try {
    await s.event('connected');
    await s.event('snapshot');
    s.feed.publish([candle(240, 7, 8), candle(300, 4, 1)]);
    assert.deepEqual((await s.event('bars')).bars, [
      { ...candle(180, 2, 12), high: 7, close: 4, duration: 180 },
    ]);
    s.feed.publish([candle(360, 5, 6)]);
    assert.deepEqual((await s.event('bars')).bars, [
      { ...candle(360, 5, 6), duration: 180 },
    ]);
    assert.equal(reads, 2);
    await s.reader.cancel();
    s.feed.publish([candle(420, 7)]);
  } finally {
    s.abort.abort();
  }
});

test('chart cache shares bounded historical pages but lets the latest page refresh independently', async () => {
  let reads = 0;
  const store = {
    bars: async () => [candle(60, ++reads)],
  } as unknown as MarketStore;
  const page = { duration: 60, before: 180, limit: 100 };
  const [a, b] = await Promise.all([
    readChartBars(store, 'binance', symbol, page),
    readChartBars(store, 'binance', symbol, page),
  ]);
  assert.equal(a, b);
  for (let i = 0; i < 2; i++)
    await readChartBars(store, 'binance', symbol, { duration: 60, limit: 100 });
  assert.equal(reads, 3);
});

test('first screen shares the closed historical prefix across live candle revisions', async () => {
  let stored = [60, 120, 180, 240].map((time) => candle(time, time));
  let prefixReads = 0,
    tailReads = 0;
  const store = {
    bars: async (
      _engine: string,
      _symbol: string,
      _duration: number,
      q: { before?: number; limit: number },
    ) => {
      if (q.before !== undefined) prefixReads++;
      else tailReads++;
      return stored
        .filter((row) => row.time < (q.before ?? Infinity))
        .slice(-q.limit);
    },
  } as unknown as MarketStore;
  assert.deepEqual(
    await latestChartBars(store, 'binance', symbol, 60, 4),
    stored,
  );
  stored = [...stored.slice(0, -1), candle(240, 304)];
  assert.deepEqual(
    await latestChartBars(store, 'binance', symbol, 60, 4),
    stored,
  );
  assert.equal(prefixReads, 1);
  assert.equal(tailReads, 2);
});
