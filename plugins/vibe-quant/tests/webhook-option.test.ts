import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { TradeError } from '../server/paper-trading/orders.js';
import {
  readOptionMarket,
  selectedOption,
  waitForWebhookOption,
  WebhookOptionError,
} from '../server/paper-trading/webhook-option.js';
import type { SelectionPreview } from '../server/product-sync/option-preview.js';

const source = 'CFFEX.IM2701';
const time = Date.parse('2026-11-20T10:01:55+08:00');
const missing = () =>
  new WebhookOptionError('FUTURE_MINUTE_MISSING', '缺少期货分钟线。');

test('option selection distinguishes missing data, direction and mixed filters', () => {
  const select = (picked: SelectionPreview) =>
    selectedOption(picked, source, 'short', 3, time / 1000);
  const failures: [SelectionPreview, string, RegExp][] = [
    [{ available: false }, 'NO_SYNCED_OPTIONS', /IM2701/],
    [
      { available: true, waitingFor: source },
      'FUTURE_MINUTE_MISSING',
      /IM2701.*10:00/,
    ],
    [
      { available: true, waitingFor: 'SSE.000852' },
      'UNDERLYING_MINUTE_MISSING',
      /000852.*10:00/,
    ],
    [{ available: true, call: 'call' }, 'NO_VALID_CONTRACTS', /看跌/],
    [
      {
        available: true,
        participationRate: 0.1,
        rejections: { put: { INSUFFICIENT_VOLUME: 2 } },
      },
      'INSUFFICIENT_VOLUME',
      /2 份.*10%.*3 手.*30 手/,
    ],
    [
      {
        available: true,
        rejections: {
          call: { NO_TRADES: 7 },
          put: { BELOW_INTRINSIC: 2, OPTION_MINUTE_MISSING: 1 },
        },
      },
      'MULTIPLE_FILTERS',
      /2 份权利金低于内在价值.*1 份缺少期权分钟线/,
    ],
  ];
  for (const [picked, reason, pattern] of failures) {
    assert.throws(
      () => select(picked),
      (error) => {
        assert.ok(error instanceof WebhookOptionError);
        const body = error.response();
        assert.equal(body.code, 'WEBHOOK_OPTION_UNAVAILABLE');
        assert.equal(body.reason, reason);
        assert.match(body.message, pattern);
        assert.deepEqual(body.rejections, picked.rejections?.put);
        return true;
      },
    );
  }
  assert.equal(select({ available: true, call: 'call', put: 'put' }), 'put');
});

test('polls immediately and every 3 seconds, stops on success, and never retries an order error', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: time });
  const signal = new AbortController().signal;
  const times: number[] = [];
  const result = waitForWebhookOption(signal, async () => {
    times.push(Date.now() - time);
    if (times.length === 1)
      return readOptionMarket(signal, async () => {
        throw new DOMException('market query timed out', 'TimeoutError');
      });
    if (times.length < 3) throw missing();
    return 'filled';
  });
  await setImmediate();
  t.mock.timers.tick(2999);
  await setImmediate();
  assert.deepEqual(times, [0]);
  t.mock.timers.tick(1);
  await setImmediate();
  t.mock.timers.tick(3000);
  assert.equal(await result, 'filled');
  t.mock.timers.tick(30000);
  assert.deepEqual(times, [0, 3000, 6000]);
  await assert.rejects(
    waitForWebhookOption(signal, async () => {
      throw new TradeError('PAPER_INSUFFICIENT_FUNDS');
    }),
    /PAPER_INSUFFICIENT_FUNDS/,
  );
});

test('returns the last option failure at 30s even if the final read stalls', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: time });
  let attempts = 0;
  const last = new WebhookOptionError('NO_TRADES', '该分钟无成交。');
  const result = waitForWebhookOption(
    new AbortController().signal,
    async (signal) => {
      attempts++;
      if (attempts < 9) throw missing();
      if (attempts === 9) throw last;
      return readOptionMarket(signal, () => new Promise(() => {}));
    },
  );
  const rejected = assert.rejects(result, (error) => error === last);
  for (let i = 1; i <= 9; i++) {
    await setImmediate();
    t.mock.timers.tick(3000);
  }
  await setImmediate();
  assert.equal(attempts, 10);
  t.mock.timers.tick(3000);
  await rejected;
  assert.equal(Date.now() - time, 30000);
});

test('cancellation interrupts both the interval and an unresolved read', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: time });
  for (const waiting of [true, false]) {
    const controller = new AbortController();
    let attempts = 0;
    const result = waitForWebhookOption(controller.signal, async (signal) => {
      attempts++;
      if (waiting) throw missing();
      return readOptionMarket(signal, () => new Promise(() => {}));
    });
    await setImmediate();
    controller.abort();
    await assert.rejects(result, { name: 'AbortError' });
    t.mock.timers.tick(30000);
    assert.equal(attempts, 1);
  }
});
