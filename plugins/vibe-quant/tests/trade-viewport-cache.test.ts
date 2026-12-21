import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  TradeViewportCache,
  type TradeInterval,
} from '../web/indicators/trade-viewport-cache';

const ranges = (...starts: number[]) =>
  starts.map((start) => ({ start, end: start + 1 }));
function fixture(t: TestContext, capacity = 10, clearMissing = false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 });
  const requests: {
    ranges: TradeInterval[];
    signal: AbortSignal;
    finish: (value: string) => void;
    fail: () => void;
  }[] = [];
  const cache = new TradeViewportCache<string>(
    capacity,
    (items) => items,
    (ranges, signal) =>
      new Promise((resolve, reject) => {
        requests.push({
          ranges,
          signal,
          finish: (value) =>
            resolve({
              values: new Map(ranges.map((r) => [r.start, value + r.start])),
              warnings: [],
            }),
          fail: () => reject(new Error('offline')),
        });
      }),
    'offline',
    clearMissing,
  );
  t.after(() => cache.stop());
  const tick = async (ms = 150) => {
    t.mock.timers.tick(ms);
    await Promise.resolve();
  };
  return { cache, requests, tick };
}

test('a pan retains overlap, shares an in-flight batch and reuses offscreen history', async (t) => {
  const { cache, requests, tick } = fixture(t);
  cache.setViewport(ranges(10, 11), true);
  await tick();
  requests[0].finish('a');
  await tick();
  cache.setViewport(ranges(11, 12), true);
  assert.deepEqual(cache.view(ranges(11, 12)).values, ['a11']);
  await tick();
  assert.deepEqual(requests[1].ranges, ranges(12));
  cache.setViewport(ranges(11, 12, 13), true);
  assert.equal(requests[1].signal.aborted, false);
  requests[1].finish('b');
  await tick();
  await tick();
  assert.deepEqual(requests[2].ranges, ranges(13));
  requests[2].finish('c');
  await tick();
  cache.setViewport(ranges(10, 11), true);
  assert.deepEqual(cache.view(ranges(10, 11)), {
    values: ['a10', 'a11'],
    warnings: [],
    pending: false,
  });
  await tick();
  assert.equal(requests.length, 3);
});

test('a partial profile stays visible while it grows or fails, and rewinding hides later data', async (t) => {
  const { cache, requests, tick } = fixture(t);
  const cutoff = (end: number) => [{ start: 100, end }];
  cache.setViewport(cutoff(105), true);
  await tick();
  requests[0].finish('old');
  await tick();
  cache.setViewport(cutoff(108), true);
  assert.deepEqual(cache.view(cutoff(108)).values, ['old100']);
  await tick();
  requests[1].fail();
  await tick();
  assert.deepEqual(cache.view(cutoff(108)), {
    values: ['old100'],
    warnings: ['offline'],
    pending: false,
  });
  cache.setViewport(cutoff(103), true);
  assert.deepEqual(cache.view(cutoff(103)).values, []);
  await tick();
  requests[2].finish('rewound');
  await tick();
  assert.deepEqual(cache.view(cutoff(103)).values, ['rewound100']);
});

test('disjoint reads are cancelled and late responses never replace cached values', async (t) => {
  const { cache, requests, tick } = fixture(t, 2);
  cache.setViewport(ranges(1, 2), true);
  await tick();
  cache.setViewport(ranges(3, 4), true);
  await tick();
  assert.ok(requests[0].signal.aborted);
  requests[1].finish('b');
  await tick();
  requests[0].finish('late');
  await tick();
  assert.deepEqual(cache.view(ranges(1, 2, 3, 4)).values, ['b3', 'b4']);
  cache.setViewport(ranges(4, 5), true);
  await tick();
  requests[2].finish('c');
  await tick();
  assert.deepEqual(cache.view(ranges(3, 4, 5)).values, ['b4', 'c5']);
});

test('live refresh preserves the previous result and requests only unsettled intervals', async (t) => {
  const { cache, requests, tick } = fixture(t);
  const view = ranges(200, 999);
  cache.setViewport(view, false);
  await tick();
  requests[0].finish('original');
  await tick(0);
  await tick(0);
  await tick(30000);
  assert.deepEqual(requests[1].ranges, ranges(999));
  assert.deepEqual(cache.view(view).values, ['original200', 'original999']);
  requests[1].finish('final');
  await tick(0);
  await tick(0);
  await tick(60000);
  assert.equal(requests.length, 2);
  assert.deepEqual(cache.view(view).values, ['original200', 'final999']);
});

test('near profile gaps clear older partial values when a longer interval fails', async (t) => {
  const { cache, requests, tick } = fixture(t, 10, true);
  cache.setViewport([{ start: 100, end: 105 }], true);
  await tick();
  requests[0].finish('old');
  await tick();
  const longer = [{ start: 100, end: 108 }];
  cache.setViewport(longer, true);
  await tick();
  requests[1].fail();
  await tick();
  assert.deepEqual(cache.view(longer), {
    values: [],
    warnings: ['offline'],
    pending: false,
  });
});
