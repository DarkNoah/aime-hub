import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PluginContext } from '@app/plugin-sdk/server';
import type { Bar } from '../shared.js';
import { factorRequirements } from '../factor-types.js';
import { builtinDetail, builtinSummaries } from '../server/factors/builtins.js';
import {
  cryptoInputs,
  CryptoFactorData,
} from '../server/factors/crypto-data.js';
import { analysisSchema } from '../server/factors/schema.js';
import { FactorService } from '../server/factors/service.js';
import type { FactorStore } from '../server/factors/store.js';

const symbols = ['BTC', 'ETH', 'SOL'].map((s) => 'BINANCE.' + s + 'USDT');
const input = {
  symbols,
  groups: 3,
  start: '2026-01-03',
  end: '2026-01-03',
  duration: 3600,
  holding_days: 1,
};
const signal = new AbortController().signal;
const builtins = builtinSummaries();

test('market, period and built-in compatibility', () => {
  assert.equal(analysisSchema.parse(input).duration, 3600);
  for (const change of [
    { market: 'perpetual' },
    { symbols: [...symbols, 'BINANCE.BTCUSDT-PERP'] },
    { symbols: [...symbols, 'KQ.m@SHFE.rb'] },
    { duration: 120 },
  ])
    assert.equal(
      analysisSchema.safeParse({ ...input, ...change }).success,
      false,
    );
  const originals = builtins.filter((f) => f.builtin!.family !== 'crypto');
  assert.equal(
    originals.filter(
      (f) => !factorRequirements(f.builtin!.fields, 'spot').length,
    ).length,
    786,
  );
  assert.deepEqual(factorRequirements(['open_interest'], 'perpetual', 60), [
    'open_interest',
  ]);
  const crypto = builtins.filter((f) => f.builtin!.family === 'crypto');
  assert.deepEqual(
    cryptoInputs(crypto.map((f) => builtinDetail(f.id)!.source)),
    ['funding_rate', 'open_interest', 'taker_buy', 'spot_close'],
  );
  assert.deepEqual(
    cryptoInputs(originals.map((f) => builtinDetail(f.id)!.source)),
    [],
  );
});

test('public inputs align to closed bars, never select future funding or stale spot prices', async () => {
  const t = Math.floor(Date.now() / 3600000) * 3600 - 10800;
  const bar = {
    symbol: 'BINANCE.BTCUSDT-PERP',
    time: t,
    duration: 3600,
    open: 101,
    high: 102,
    low: 100,
    close: 101,
    volume: 10,
  };
  const data = new CryptoFactorData(async (url) => {
    const symbol = 'BTCUSDT';
    assert.equal(url.searchParams.get('symbol'), symbol);
    const result = url.pathname.endsWith('fundingRate')
      ? [
          { symbol, fundingTime: (t + 3600) * 1000, fundingRate: '0.009' },
          { symbol, fundingTime: t * 1000 + 1, fundingRate: '0.001' },
        ]
      : url.pathname.endsWith('openInterestHist')
        ? [{ symbol, timestamp: (t + 3600) * 1000, sumOpenInterest: '1234' }]
        : [[t * 1000, '100', '100', '100', '100', '10', 0, 0, 0, '6']];
    return { status: 200, text: JSON.stringify(result) };
  });
  const bars = [
    { ...bar },
    { ...bar, time: t + 3600 },
    { ...bar, time: t + 7200 },
  ];
  await data.enrich(
    bars,
    ['funding_rate', 'open_interest', 'spot_close', 'taker_buy'],
    signal,
    t + 7200,
  );
  assert.deepEqual(bars[0], {
    ...bar,
    funding_rate: 0.001,
    open_interest: 1234,
    spot_close: 100,
    taker_buy: 6,
  });
  assert.deepEqual(bars[1], { ...bar, time: t + 3600, funding_rate: 0.009 });
  assert.deepEqual(bars[2], { ...bar, time: t + 7200 });
  await assert.rejects(
    data.enrich(bars, ['taker_buy'], AbortSignal.abort()),
    /abort/i,
  );
});

test('factor service runs the real Python worker for spot weekend bars without changing cached candles', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const workspace = await mkdtemp(join(tmpdir(), 'crypto-factor-'));
  const start = Date.parse('2026-01-03T00:00:00+08:00') / 1000;
  const bars: Bar[] = symbols.flatMap((symbol, j) =>
    Array.from({ length: 24 }, (_, i) => {
      const price = 100 * (1 + 0.0001 * (j + 1)) ** i;
      return Object.freeze({
        symbol,
        time: start + i * 3600,
        duration: 3600,
        open: price,
        high: price + 1,
        low: price - 1,
        close: price + 0.1,
        volume: 10,
        amount: price * 10,
      });
    }),
  );
  const cryptoFactors = new CryptoFactorData(async (url) => {
    assert.equal(url.searchParams.get('timeZone'), '8');
    const pair = url.searchParams.get('symbol');
    const data = bars
      .filter((b) => b.symbol === 'BINANCE.' + pair)
      .map((b) => [
        b.time * 1000,
        0,
        0,
        0,
        0,
        b.volume,
        0,
        0,
        0,
        3 + symbols.indexOf(b.symbol),
      ]);
    return { status: 200, text: JSON.stringify(data) };
  });
  const market = {
    config: { engine: 'binance' },
    state: { instrument: async () => ({ kind: 'crypto' }) },
    store: {
      cryptoFactors,
      bars: async (
        engine: string,
        symbol: string,
        period: number,
        q: { after?: number; before: number },
      ) => {
        assert.equal(engine, 'binance');
        assert.equal(period, 3600);
        return bars.filter(
          (b) =>
            b.symbol === symbol && b.time > (q.after ?? 0) && b.time < q.before,
        );
      },
    },
  };
  const service = new FactorService(
    {
      runtime: {
        paths: { pluginRoot: root },
        ensureWorkspace: async () => workspace,
      },
    } as unknown as PluginContext,
    {
      detail: async (id: string) => builtinDetail(id),
      saveAnalysis: async () => {},
    } as unknown as FactorStore,
    market as unknown as ConstructorParameters<typeof FactorService>[2],
    async () => process.env.QUANT_TEST_PYTHON ?? 'python3',
  );
  try {
    const id = builtins.find((b) => b.name === '主动买卖比')!.id;
    const run = await service.analyze(
      'test',
      id,
      analysisSchema.parse(input),
      signal,
    );
    assert.equal(run.status, 'completed', run.message);
    assert.equal(run.report!.metrics.observations, 22);
    assert.equal(run.report!.latest[0].value, 1);
    assert.equal(run.config.market, 'spot');
    assert.ok(!bars.some((b) => 'taker_buy' in b));
  } finally {
    await service.stop();
    await rm(workspace, { recursive: true, force: true });
  }
});
