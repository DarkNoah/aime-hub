import assert from 'node:assert/strict';
import test from 'node:test';
import { compactTokens, dailySeries } from './format';
import { buildTrend, shareFormatter, trendScale } from './trend';

test('token values use k/m/b consistently without losing zeros or missing values', () => {
  for (const [count, display] of [
    [null, '—'],
    [0, '0'],
    [999, '999'],
    [1000, '1k'],
    [1250, '1.25k'],
    [999_999, '1m'],
    [1_000_000, '1m'],
    [123_456_789, '123.46m'],
    [999_999_999, '1b'],
    [1_000_000_000, '1b'],
    [1_250_000_000, '1.25b'],
    [1_000_000_000_000, '1,000b'],
  ] as const) {
    assert.equal(compactTokens(count), display);
  }
});

test('daily stacks keep gaps, duplicate names, missing accounts and stable user colors', () => {
  const range = { from: '2024-02-28', to: '2024-03-01' };
  const [first, , last] = dailySeries([], range);
  const { days, users, peak } = buildTrend(
    {
      daily: [
        { ...first, totalTokens: 10 },
        { ...last, totalTokens: 40 },
      ],
      userTrend: [
        {
          id: 'a',
          name: 'Lee',
          totalTokens: 25,
          tokensByDate: { [last.date]: 25 },
        },
        {
          id: 'b',
          name: 'Lee',
          totalTokens: 20,
          tokensByDate: { [first.date]: 10, [last.date]: 10 },
        },
        {
          id: 'c',
          name: null,
          totalTokens: 5,
          tokensByDate: { [last.date]: 5 },
        },
      ],
    },
    range,
  );
  assert.deepEqual(
    users.map((user) => user.label),
    ['Lee · a', 'Lee · b', 'c'],
  );
  assert.equal(days[1].date, '2024-02-29');
  assert.deepEqual(days[1].users, []);
  assert.equal(days[0].users[0].color, days[2].users[1].color);
  assert.equal(peak.date, last.date);
  for (const day of days)
    assert.equal(
      day.users.reduce((total, user) => total + user.tokens, 0),
      day.totalTokens,
    );
});

test('zero days have a safe scale and tiny contributions never display as zero', () => {
  const range = { from: '2026-01-01', to: '2026-01-01' };
  const { days, peak } = buildTrend({ daily: [], userTrend: [] }, range);
  assert.equal(days.length, 1);
  assert.ok(trendScale(peak.totalTokens) > 0);
  assert.ok(trendScale(41_000_000) >= 41_000_000);
  for (const locale of ['zh-CN', 'en']) {
    const share = shareFormatter(locale);
    assert.equal(share(0, 0), '—');
    assert.equal(share(5, 5), '100%');
    assert.equal(share(1, 4), '25%');
    assert.equal(share(1, 10000), '<0.1%');
    assert.equal(share(9999, 10000), '>99.9%');
  }
});
