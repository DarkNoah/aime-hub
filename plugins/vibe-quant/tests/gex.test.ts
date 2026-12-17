import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateAtmIv,
  calculateGex,
  type OptionMark,
} from '../server/gex/calculation.js';
import { readGex } from '../server/gex/snapshot.js';
import { readAtmIvSeries } from '../server/gex/series.js';
import { atmIvIndicator } from '../web/indicators/main/atm-iv.js';
import { gexIndicator } from '../web/indicators/main/gex.js';
import {
  drawGexProfile,
  gexProfileWidth,
} from '../web/indicators/main/gex/draw.js';
import { defaultParameters } from '../web/indicators/preferences.js';
import { marketViewRoutes } from '../server/market-view.js';
import { readChartExtras } from '../server/chart-image/context.js';
import { historicalInstrument } from '../server/symbols.js';
import { supportsGex } from '../gex.js';
import type { Bar } from '../shared.js';

import { randomUUID } from 'node:crypto';
import { MarketStore } from '../server/clickhouse.js';
import { parseConfig } from '../server/config.js';
import type { Quote } from '../shared.js';

const asOf = 1796349600,
  expiry = '2026-12-18',
  symbol = 'CFFEX.IM2612';
// Independent normal-CDF reference, forward 6400, annual IV 22%, zero rate.
const chain: OptionMark[] = [
  408.12051962, 237.02331982, 110.81633043, 39.69556908, 10.57472918,
].flatMap((call, i) => {
  const strike = 6000 + i * 200;
  return (['C', 'P'] as const).map((right) => ({
    symbol: 'CFFEX.MO2612-' + right + '-' + strike,
    strike,
    right,
    expiry,
    multiplier: 100,
    price: right === 'C' ? call : call - 6400 + strike,
    oi: (right === 'C' ? i === 3 : i === 1) ? 100 : 1,
  }));
});
const bar: Bar = {
  symbol,
  time: asOf - 60,
  duration: 60,
  open: 6384,
  high: 6385,
  low: 6383,
  close: 6384,
  volume: 1,
};
const params = defaultParameters(gexIndicator);
test('GEX inverts reference marks, aggregates each side, reprices Flip, and projects index levels into IM', () => {
  const s = calculateGex(chain, [expiry], asOf, 6400, 6384);
  assert.equal(s.covered, 10);
  assert.deepEqual(
    s.strikes.map((row) => row.strike),
    [6800, 6600, 6400, 6200, 6000],
  );
  assert.ok(s.strikes.every((row) => row.covered === 2 && row.contracts === 2));
  assert.ok(
    Math.abs(
      s.strikes.reduce((sum, row) => sum + row.net!, 0) - (s.call! + s.put!),
    ) < 1e-8,
  );
  assert.ok(Math.abs(s.atmIv! - 22) < 0.001);
  assert.ok(Math.abs(s.atmGamma! - 0.001435754) < 1e-8);
  assert.ok(Math.abs(s.skew!) < 0.001);
  assert.ok(
    Math.abs(
      s.call! - (18852.297 + 44296.7 + 58808.478 + 46450.225 * 100 + 22856.178),
    ) < 10,
  );
  assert.equal(s.callWall, 6600);
  assert.equal(s.putWall, 6200);
  assert.ok(s.flip! > 6200 && s.flip! < 6600);
  assert.ok(
    Math.abs(
      s.flip! -
        Math.sqrt(6200 * 6600) *
          Math.exp((-(0.22 ** 2) * (expirySeconds() / 31536000)) / 2),
    ) < 0.02,
  );
  const context = { gex: { snapshot: s } };
  const overlay = gexIndicator.renderOverlay!(
    [bar, { ...bar, time: asOf }],
    params,
    60,
    context,
  );
  assert.deepEqual(
    overlay.drawings.map((d) => d.from),
    [0, 0, 0],
  );
  assert.deepEqual(
    overlay.drawings.map((d) => d.top),
    [6584, s.flip! - 16, 6184],
  );
  assert.equal(overlay.dashboards?.length, 1);
  assert.equal(overlay.dashboards![0].position, 'top-left');
  assert.equal(overlay.gexProfile?.basis, -16);
  assert.equal(overlay.gexProfile?.strikes.length, 5);
  assert.deepEqual(
    gexIndicator.renderOverlay!(
      [bar],
      { ...params, showLevels: false, showPanel: false, showProfile: false },
      60,
      context,
    ),
    { drawings: [], dashboards: [] },
  );
  const profileOnly = gexIndicator.renderOverlay!(
    [bar],
    { ...params, showLevels: false, showPanel: false, showProfile: true },
    60,
    context,
  );
  assert.equal(profileOnly.drawings.length, 0);
  assert.equal(profileOnly.dashboards?.length, 0);
  assert.equal(profileOnly.gexProfile?.strikes.length, 5);
});
function expirySeconds() {
  return Date.parse(expiry + 'T15:00:00+08:00') / 1000 - asOf;
}
test('coincident walls keep their own options and signed GEX before IM basis mapping', () => {
  // MO2612, 2026-12-17 close. C-6300 has more OI, but lower Gamma than C-6200.
  const marks = (
    [
      ['C', 6100, 120.4, 3882],
      ['C', 6200, 49.3, 7698],
      ['C', 6300, 16.3, 10363],
      ['P', 6100, 13.1, 6613],
      ['P', 6200, 42.5, 6554],
      ['P', 6300, 106.5, 2676],
    ] as const
  ).map(([right, strike, price, oi]) => ({
    ...chain[0],
    symbol: `CFFEX.MO2612-${right}-${strike}`,
    right,
    strike,
    price,
    oi,
  }));
  const end = Date.parse('2026-12-17T15:00:00+08:00') / 1000;
  const snapshot = calculateGex(marks, [expiry], end, 6203.24, 6210);
  assert.equal(snapshot.callWall, 6200);
  assert.equal(snapshot.putWall, 6200);
  const panel = gexIndicator.renderOverlay!(
    [{ ...bar, time: end - 60, close: 6210 }],
    params,
    60,
    { gex: { snapshot } },
  ).dashboards![0];
  for (const [name, contracts, code, amount] of [
    [
      'Call Wall',
      panel.gexSummary!.callWallContracts,
      'MO2612-C-6200',
      1032823297,
    ],
    [
      'Put Wall',
      panel.gexSummary!.putWallContracts,
      'MO2612-P-6200',
      -869807523,
    ],
  ] as const) {
    assert.equal(contracts.length, 1);
    assert.equal(contracts[0].symbol, 'CFFEX.' + code);
    assert.equal(contracts[0].expiry, expiry);
    assert.equal(Math.round(contracts[0].exposure), amount);
    assert.equal(panel.rows.find((r) => r.label === name)?.value, '6,206.8');
    assert.equal(
      panel.rows.find((r) => r.label === name + ' 合约')?.value,
      code,
    );
  }
});

test('two-expiry walls include only contributing contracts at the aggregate winning strike', () => {
  const next = '2027-01-15';
  // Each month has a different call peak. Together the 6400 calls win.
  function openInterest(o: OptionMark, day: string) {
    if (o.right === 'P')
      return day === next ? null : o.strike === 6200 ? 100 : 0;
    if (o.strike === 6400) return 50;
    return o.strike === (day === next ? 6600 : 6200) ? 100 : 0;
  }
  const options = [expiry, next].flatMap((day) =>
    chain.map((o) => ({
      ...o,
      expiry: day,
      symbol: day === next ? o.symbol.replace('2612', '2701') : o.symbol,
      oi: openInterest(o, day),
    })),
  );
  const s = calculateGex(options, [expiry, next], asOf, 6400, 6384);
  assert.equal(s.callWall, 6400);
  assert.equal(s.putWall, 6200);
  assert.deepEqual(
    s.callWallContracts.map((c) => c.symbol),
    ['CFFEX.MO2612-C-6400', 'CFFEX.MO2701-C-6400'],
  );
  assert.deepEqual(
    s.putWallContracts.map((c) => c.symbol),
    ['CFFEX.MO2612-P-6200'],
  );
  assert.equal(
    s.callWallContracts.reduce((sum, c) => sum + c.exposure, 0),
    s.strikes.find((r) => r.strike === 6400)!.net,
  );
});

test('25Δ skew subtracts put IV from call IV after interpolating each wing', () => {
  // MO2612 closing wing prices with a synthetic ATM pair fixing F at 5950.5.
  const marks = (
    [
      ['P', 5600, 54.2],
      ['P', 5700, 75.7],
      ['C', 6000, 125],
      ['P', 6000, 174.5],
      ['C', 6200, 65.9],
      ['C', 6300, 45.1],
    ] as const
  ).map(([right, strike, price]) => ({
    ...chain[0],
    symbol: 'CFFEX.MO2612-' + right + '-' + strike,
    right,
    strike,
    price,
  }));
  const end = Date.parse('2026-12-07T15:00:00+08:00') / 1000;
  const snapshot = calculateGex(marks, [expiry], end, 5980.25, 5960.6);
  // Call IV 38.39575%, put IV 43.26541%.
  assert.ok(Math.abs(snapshot.skew! + 4.86966) < 0.00001);
  const overlay = gexIndicator.renderOverlay!(
    [{ ...bar, time: end - 60 }],
    params,
    60,
    { gex: { snapshot } },
  );
  assert.equal(
    overlay.dashboards![0].rows.find((row) => row.label.includes('25Δ'))?.value,
    '-4.87 pp',
  );
});

test('positive 25Δ skew when exchange call IV exceeds put IV', () => {
  const marks = chain.slice(0, 2).map((o) => ({
    ...o,
    gamma: 0.001,
    delta: o.right === 'C' ? 0.25 : -0.25,
    iv: o.right === 'C' ? 0.26 : 0.21,
  }));
  const s = calculateGex(marks, [expiry], asOf, 6400, 6400, 'binance');
  assert.ok(Math.abs(s.skew! - 5) < 1e-8);
});

test('ATM IV distance-weights the two strikes bracketing forward and falls back when unbracketed', () => {
  const makeBinance = (
    strike: number,
    callIv: number,
    putIv: number,
    exp = expiry,
  ): OptionMark[] => [
    {
      symbol: `BTC-${exp}-${strike}-C`,
      strike,
      right: 'C',
      expiry: exp,
      multiplier: 1,
      price: null,
      oi: 10,
      gamma: 0.001,
      iv: callIv,
      delta: 0.5,
    },
    {
      symbol: `BTC-${exp}-${strike}-P`,
      strike,
      right: 'P',
      expiry: exp,
      multiplier: 1,
      price: null,
      oi: 10,
      gamma: 0.001,
      iv: putIv,
      delta: -0.5,
    },
  ];
  const nextExpiry = '2027-01-15';
  const marks = [
    ...makeBinance(6000, 0.25, 0.23), // strike IV = 24%
    ...makeBinance(6200, 0.19, 0.21), // strike IV = 20%
    ...makeBinance(6400, 0.18, 0.18), // strike IV = 18%
    ...makeBinance(6000, 0.35, 0.35, nextExpiry),
    ...makeBinance(6200, 0.35, 0.35, nextExpiry),
  ];
  // Forward = 6150: 75% weight on 6200 (dist 50), 25% weight on 6000 (dist 150).
  const interpolated = calculateGex(
    marks,
    [expiry, nextExpiry],
    asOf,
    6150,
    6150,
    'binance',
  );
  assert.ok(Math.abs(interpolated.atmIv! - 21) < 1e-8);
  // Exact strike match, below-range fallback, and above-range fallback.
  const exact = calculateGex(marks, [expiry], asOf, 6000, 6000, 'binance');
  assert.ok(Math.abs(exact.atmIv! - 24) < 1e-8);
  const below = calculateGex(marks, [expiry], asOf, 5900, 5900, 'binance');
  assert.ok(Math.abs(below.atmIv! - 24) < 1e-8);
  const above = calculateGex(marks, [expiry], asOf, 6500, 6500, 'binance');
  assert.ok(Math.abs(above.atmIv! - 18) < 1e-8);

  // Domestic index options: invert IV from prices with parity forward F = 6350
  // between 6200 (26% IV) and 6400 (22% IV) -> 0.25 * 26% + 0.75 * 22% = 23%.
  const years = expirySeconds() / (365 * 86400);
  const b76Call = (f: number, k: number, iv: number) => {
    const w = iv * Math.sqrt(years);
    const d1 = Math.log(f / k) / w + w / 2;
    const erf = (x: number) => {
      const s = Math.sign(x),
        t = 1 / (1 + 0.3275911 * Math.abs(x));
      const y =
        1 -
        ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t -
          0.284496736) *
          t +
          0.254829592) *
          t *
          Math.exp(-x * x);
      return s * y;
    };
    const norm = (x: number) => 0.5 * (1 + erf(x / Math.SQRT2));
    return f * norm(d1) - k * norm(d1 - w);
  };
  const moMarks: OptionMark[] = (
    [
      [6200, 0.26],
      [6400, 0.22],
      [6600, 0.19],
    ] as const
  ).flatMap(([strike, iv]) => {
    const call = b76Call(6350, strike, iv);
    return (['C', 'P'] as const).map((right) => ({
      symbol: `CFFEX.MO2612-${right}-${strike}`,
      strike,
      right,
      expiry,
      multiplier: 100,
      price: right === 'C' ? call : call - 6350 + strike,
      oi: 10,
    }));
  });
  const moSnapshot = calculateGex(moMarks, [expiry], asOf, 6360, 6345);
  assert.ok(Math.abs(moSnapshot.atmIv! - 23) < 0.001);
  // Fast calculateAtmIv helper matches calculateGex().atmIv identically.
  assert.equal(
    calculateAtmIv(moMarks, expiry, asOf, 6360, 'mo'),
    moSnapshot.atmIv,
  );
  assert.equal(
    calculateAtmIv(marks, expiry, asOf, 6150, 'binance'),
    interpolated.atmIv,
  );
  assert.equal(
    calculateAtmIv(marks, expiry, asOf, 5900, 'binance'),
    below.atmIv,
  );
  assert.equal(
    calculateAtmIv(marks, expiry, asOf, 6500, 'binance'),
    above.atmIv,
  );
});

test('ATM IV series reads per-bar domestic option marks, respects quotes override, scope and renders dual-Y background plot', async () => {
  const next = '2027-01-15';
  const t1 = asOf - 120;
  const t2 = asOf - 60;
  const allOptions = [
    ...chain,
    ...chain.map((o) => ({
      ...o,
      expiry: next,
      symbol: o.symbol.replace('2612', '2701'),
    })),
  ];
  const store = {
    table: (name: string) => name,
    rows: async (sql: string) => {
      if (sql.includes('argMax(close, time) AS spot')) {
        return [
          { barTime: t1, minute: t1, spot: 6400 },
          { barTime: t2, minute: t2, spot: 6400 },
        ];
      }
      if (sql.includes('quant_instruments')) {
        return allOptions.map((o) => ({
          metadata: JSON.stringify({
            kind: 'option',
            symbol: o.symbol,
            expiryDay: o.expiry,
            optionRight: o.right,
            strike: o.strike,
            volumeMultiple: o.multiplier,
          }),
        }));
      }
      if (sql.includes('FROM quotes')) {
        return allOptions
          .filter((o) => o.right === 'P')
          .flatMap((o) => [
            { symbol: o.symbol, minute: t1, mid: o.price! },
            { symbol: o.symbol, minute: t2, mid: o.price! },
          ]);
      }
      return allOptions
        .filter((o) => o.right === 'C')
        .flatMap((o) => [
          { symbol: o.symbol, minute: t1, close: o.price! },
          { symbol: o.symbol, minute: t2, close: o.price! },
        ]);
    },
  } as unknown as Parameters<typeof readAtmIvSeries>[0];

  const nearSeries = await readAtmIvSeries(
    store,
    symbol,
    { starts: [t1, t2], duration: 60, scope: 'near', asOf },
    new AbortController().signal,
  );
  assert.equal(nearSeries.points.length, 2);
  assert.deepEqual(
    nearSeries.points.map((p) => p.time),
    [t1, t2],
  );
  assert.ok(nearSeries.points.every((p) => p.expiry === expiry));
  assert.ok(Math.abs(nearSeries.points[1].iv - 22) < 0.001);

  const nextSeries = await readAtmIvSeries(
    store,
    symbol,
    { starts: [t1, t2], duration: 60, scope: 'next', asOf },
    new AbortController().signal,
  );
  assert.equal(nextSeries.points.length, 2);
  assert.ok(nextSeries.points.every((p) => p.expiry === next));

  const atmParams = defaultParameters(atmIvIndicator);
  const barsForPlot: Bar[] = [
    { ...bar, time: t1 },
    { ...bar, time: t2 },
    { ...bar, time: asOf },
  ];
  const ctx = {
    atmIv: new Map(nearSeries.points.map((p) => [p.time, p])),
  };
  const [areaPlot] = atmIvIndicator.render(barsForPlot, atmParams, ctx);
  assert.equal(areaPlot.type, 'area');
  assert.equal(areaPlot.percentAxis, 'left');
  assert.equal(areaPlot.percentAxisPrecision, 2);
  assert.equal(areaPlot.background, true);
  assert.equal(areaPlot.data.length, 3);
  assert.ok(areaPlot.data[0].value! > 20);
  assert.equal(areaPlot.data[2].value, undefined);

  const [linePlot] = atmIvIndicator.render(
    barsForPlot,
    { ...atmParams, showFill: false },
    ctx,
  );
  assert.equal(linePlot.type, 'line');
  assert.equal(linePlot.percentAxis, 'left');
  assert.equal(linePlot.background, true);

  // Route validation & execution
  const instrument = historicalInstrument(symbol);
  const routes = marketViewRoutes(
    () =>
      ({
        config: { engine: 'tqsdk' },
        store,
        state: {
          viewInstrument: async (_e: string, s: string) =>
            s === symbol ? instrument : null,
        },
      }) as unknown as ReturnType<Parameters<typeof marketViewRoutes>[0]>,
  );
  const bad = await routes.request('/atm-iv?symbol=SHFE.rb2612', {
    method: 'POST',
    body: JSON.stringify({ starts: [t1], duration: 60, scope: 'near' }),
  });
  assert.equal(bad.status, 400);
  const ok = await routes.request('/atm-iv?symbol=' + symbol, {
    method: 'POST',
    body: JSON.stringify({ starts: [t1, t2], duration: 60, scope: 'near', asOf }),
  });
  assert.equal(ok.status, 200);
  const payload = (await ok.json()) as { points: { time: number; iv: number }[] };
  assert.equal(payload.points.length, 2);
});

test('GEX is deterministic across input order on equidistant strikes and reads argMaxIf valid mid quotes', async () => {
  // Spot = 6300 is equidistant from 6200 & 6400 (dist 100) and from 6000 & 6600 (dist 300).
  // Give 6000 and 6600 slightly different implied forwards so tie-breaking matters.
  const skewed = chain.map((o) =>
    o.strike === 6000 && o.right === 'C'
      ? { ...o, price: o.price! + 5 }
      : o.strike === 6600 && o.right === 'C'
        ? { ...o, price: o.price! - 5 }
        : o,
  );
  const a = calculateGex(skewed, [expiry], asOf, 6300, 6285);
  const b = calculateGex(skewed.slice().reverse(), [expiry], asOf, 6300, 6285);
  assert.deepEqual(a, b);

  const queries: string[] = [];
  const source = {
    table: (name: string) => name,
    bars: async () => [bar],
    minuteSnapshot: async (_e: string, symbols: string[]) =>
      symbols[0] === 'SSE.000852'
        ? [{ ...bar, symbol: 'SSE.000852', close: 6400 }]
        : [],
    rows: async (sql: string) => {
      queries.push(sql);
      if (sql.includes('quant_instruments')) {
        assert.match(sql, /ORDER BY symbol/);
        return chain.map((o) => ({
          metadata: JSON.stringify({
            kind: 'option',
            symbol: o.symbol,
            expiryDay: o.expiry,
            optionRight: o.right,
            strike: o.strike,
            volumeMultiple: o.multiplier,
          }),
        }));
      }
      assert.match(sql, /argMaxIf\(tuple\(\(bid \+ ask\) \/ 2\)/);
      return chain.map((o) => ({
        symbol: o.symbol,
        mid: o.price!,
        openInterest: o.oi,
      }));
    },
  } as unknown as Parameters<typeof readGex>[0];
  const result = await readGex(
    source,
    symbol,
    asOf,
    'near',
    new AbortController().signal,
  );
  assert.ok('snapshot' in result);
  assert.equal(result.snapshot.covered, 10);
  assert.ok(Math.abs(result.snapshot.atmIv! - 22) < 0.001);
});

test('missing OI or prices stay unavailable, balanced books have no flip, sparse wings have no skew', () => {
  const missing = calculateGex(
    chain.map((o) => ({ ...o, oi: null })),
    [expiry],
    asOf,
    6400,
    6384,
  );
  assert.equal(missing.call, null);
  assert.deepEqual(missing.callWallContracts, []);
  assert.deepEqual(missing.putWallContracts, []);
  assert.equal(missing.flip, null);
  assert.equal(missing.covered, 0);
  assert.ok(
    missing.strikes.every((row) => row.covered === 0 && row.net === null),
  );
  assert.ok(missing.atmIv);
  const equal = calculateGex(
    chain.map((o) => ({ ...o, oi: 0 })),
    [expiry],
    asOf,
    6400,
    6384,
  );
  assert.equal(equal.call, 0);
  assert.ok(equal.strikes.every((row) => row.net === 0));
  assert.equal(equal.callWall, null);
  assert.deepEqual(equal.callWallContracts, []);
  assert.deepEqual(equal.putWallContracts, []);
  assert.equal(equal.flip, null);
  const atmOnly = calculateGex(
    chain.filter((o) => o.strike === 6400),
    [expiry],
    asOf,
    6400,
    6384,
  );
  assert.equal(atmOnly.skew, null);
  assert.equal(atmOnly.flip, null);
  const oneSide = calculateGex(
    chain.filter((o) => o.right === 'P'),
    [expiry],
    asOf,
    6400,
    6384,
  );
  assert.equal(oneSide.covered, 0);
});
test('snapshot bounds all history reads, uses archived OI or contemporaneous quotes, and selects the requested expiry', async () => {
  const next = '2027-01-15',
    spot = 'SSE.000852';
  const options = [
    ...chain,
    ...chain.map((o) => ({
      ...o,
      expiry: next,
      symbol: o.symbol.replace('2612', '2701'),
    })),
  ];
  const source = {
    table: (name: string) => name,
    bars: async (_e: string, s: string, _d: number, q: { before: number }) => {
      assert.equal(s, symbol);
      assert.equal(q.before, asOf - 59);
      return [bar];
    },
    rows: async (sql: string, p: Record<string, string>) => {
      if (sql.includes('quant_instruments'))
        return options.map((o) => ({
          metadata: JSON.stringify({
            kind: 'option',
            symbol: o.symbol,
            expiryDay: o.expiry,
            optionRight: o.right,
            strike: o.strike,
            volumeMultiple: 100,
            expired: true,
          }),
        }));
      assert.equal(Number(p.end), asOf);
      assert.equal(Number(p.from), asOf - 60);
      return options
        .filter((o) => o.right === 'P')
        .map((o) => ({
          symbol: o.symbol,
          openInterest: o.oi,
          bid: o.price! - 0.1,
          ask: o.price! + 0.1,
          time: asOf - 1,
        }));
    },
    minuteSnapshot: async (_e: string, symbols: string[], t: number) => {
      assert.equal(t, asOf - 60);
      return symbols[0] === spot
        ? [{ ...bar, symbol: spot, close: 6400 }]
        : options
            .filter((o) => symbols.includes(o.symbol) && o.right === 'C')
            .map((o) => ({
              ...bar,
              symbol: o.symbol,
              close: o.price!,
              openInterest: o.oi,
            }));
    },
  } as unknown as Parameters<typeof readGex>[0];
  for (const [scope, expiries] of [
    ['near', [expiry]],
    ['next', [next]],
    ['both', [expiry, next]],
  ] as const) {
    const result = await readGex(
      source,
      symbol,
      asOf,
      scope,
      new AbortController().signal,
    );
    assert.ok('snapshot' in result);
    assert.deepEqual(result.snapshot.expiries, expiries);
    assert.deepEqual(
      result.snapshot.callWallContracts.map((c) => c.expiry),
      expiries,
    );
    assert.deepEqual(
      result.snapshot.putWallContracts.map((c) => c.expiry),
      expiries,
    );
    assert.equal(result.snapshot.covered, 10 * expiries.length);
    assert.equal(result.snapshot.strikes.length, 5);
    assert.ok(
      result.snapshot.strikes.every(
        (row) =>
          row.covered === 2 * expiries.length && row.contracts === row.covered,
      ),
    );
  }
});
test('cash, dated and main charts read the matching chain and project levels only on futures', async () => {
  for (const [product, option, index] of [
    ['IH', 'HO', 'SSE.000016'],
    ['IF', 'IO', 'SSE.000300'],
    ['IM', 'MO', 'SSE.000852'],
  ] as const) {
    const options = chain.map((o) => ({
      ...o,
      symbol: o.symbol.replace('MO', option),
    }));
    for (const target of [
      index,
      'CFFEX.' + product + '2612',
      'KQ.m@CFFEX.' + product,
    ]) {
      const cash = target === index;
      const chart = { ...bar, symbol: target, close: cash ? 6400 : 6384 };
      const store = {
        table: (name: string) => name,
        bars: async (
          engine: string,
          s: string,
          duration: number,
          query: { before: number },
        ) => {
          assert.deepEqual(
            [engine, s, duration, query.before],
            [cash ? 'tdx' : 'tqsdk', target, 60, asOf - 59],
          );
          return [chart];
        },
        rows: async (sql: string, p: Record<string, string>) => {
          if (sql.includes('FROM quotes')) return [];
          assert.match(sql, /startsWith\(symbol,\s*\{prefix:String\}\)/);
          assert.equal(p.prefix, 'CFFEX.' + option);
          return options.map((o) => ({
            metadata: JSON.stringify({
              kind: 'option',
              symbol: o.symbol,
              expiryDay: expiry,
              optionRight: o.right,
              strike: o.strike,
              volumeMultiple: o.multiplier,
            }),
          }));
        },
        minuteSnapshot: async (
          engine: string,
          symbols: string[],
          minute: number,
        ) => {
          assert.equal(minute, bar.time);
          if (symbols[0] === index) {
            assert.ok(!cash);
            assert.equal(engine, 'tdx');
            return [{ ...bar, symbol: index, close: 6400 }];
          }
          assert.equal(engine, 'tqsdk');
          assert.deepEqual(
            symbols,
            options.map((o) => o.symbol),
          );
          return options.map((o) => ({
            ...bar,
            symbol: o.symbol,
            close: o.price,
            openInterest: o.oi,
          }));
        },
      } as unknown as MarketStore;
      const config = {
        engine: 'tdx',
        tqUser: 'test',
        tqPassword: 'test',
      } as const;
      const instrument = historicalInstrument(target);
      const routes = marketViewRoutes(
        () =>
          ({
            config,
            store,
            state: { viewInstrument: async () => instrument },
          }) as unknown as ReturnType<Parameters<typeof marketViewRoutes>[0]>,
      );
      const response = await routes.request(
        '/gex?' + new URLSearchParams({ symbol: target, asOf: String(asOf) }),
      );
      assert.equal(response.status, 200);
      const { snapshot } = await response.json();
      assert.equal(snapshot.covered, chain.length);
      assert.equal(snapshot.spot, 6400);
      assert.equal(snapshot.future, chart.close);
      assert.match(snapshot.atmContract, new RegExp('^CFFEX[.]' + option));
      const overlay = gexIndicator.renderOverlay!(
        [chart],
        { ...params, details: true },
        60,
        { gex: { snapshot } },
      );
      const panel = overlay.dashboards![0];
      assert.equal(panel.title, 'GEX · ' + option + ' 期权');
      assert.equal(panel.gexSummary?.tenor, option + '2612');
      assert.equal(panel.gexSummary?.futureProduct, cash ? undefined : product);
      assert.equal(overlay.gexProfile?.basis, cash ? 0 : -16);
      assert.equal(
        overlay.gexProfile?.futureProduct,
        cash ? undefined : product,
      );
      assert.equal(
        panel.rows.some((r) => r.label === '期现基差'),
        !cash,
      );
      assert.equal(overlay.drawings[0].top, cash ? 6600 : 6584);
      assert.equal(overlay.drawings[2].top, cash ? 6200 : 6184);
      const extras = await readChartExtras(
        store,
        config as Parameters<typeof readChartExtras>[1],
        {} as Parameters<typeof readChartExtras>[2],
        {
          bars: [chart],
          instrument,
          indicators: ['gex'],
          asOf: asOf + 3600,
          signal: new AbortController().signal,
        },
      );
      assert.deepEqual(extras.gex, { snapshot });
    }
  }
});

test('GEX requires a matching index option family and an available options provider', () => {
  for (const symbol of [
    'SSE.000001',
    'SSE.000905',
    'CFFEX.IC2612',
    'CFFEX.HO2612-C-3000',
    'SHFE.rb2612',
  ])
    assert.equal(supportsGex(symbol, ['tqsdk']), false);
  assert.equal(supportsGex('SSE.000016', ['tdx']), false);
  assert.equal(supportsGex('SSE.000016', ['tushare', 'tqsdk']), true);
  assert.equal(supportsGex('BINANCE.BTCUSDT', ['binance']), true);
  assert.equal(supportsGex('BINANCE.ETHUSDT', ['binance']), true);
});

test('15:00 replay recovers only contracts with same-minute ticks and preserves authoritative zero OI', async () => {
  const end = Date.parse('2026-12-03T15:00:00+08:00') / 1000;
  const minute = end - 60;
  const [first, second, third] = chain;
  let tickReads = 0;
  const source = {
    table: (name: string) => name,
    bars: async () => [{ ...bar, time: minute }],
    minuteSnapshot: async (
      _engine: string,
      symbols: string[],
      time: number,
    ) => {
      assert.equal(time, minute);
      if (symbols[0] === 'SSE.000852')
        return [{ ...bar, symbol: symbols[0], time, close: 6400 }];
      return chain.map((o) => ({
        ...bar,
        symbol: o.symbol,
        time,
        close: o.price!,
        volume: o === first ? 0 : 1,
        openInterest: o === first ? 0 : null,
      }));
    },
    rows: async (sql: string, p: Record<string, string>) => {
      if (sql.includes('quant_instruments'))
        return chain.map((o) => ({
          metadata: JSON.stringify({
            kind: 'option',
            symbol: o.symbol,
            expiryDay: expiry,
            optionRight: o.right,
            strike: o.strike,
            volumeMultiple: o.multiplier,
          }),
        }));
      if (sql.includes('FROM quotes')) return [];
      assert.match(sql, /FROM ticks FINAL/);
      assert.match(
        sql,
        /timeNs >= \{startNs:UInt64\} AND timeNs < \{endNs:UInt64\}/,
      );
      assert.equal(p.day, '2026-12-03');
      assert.equal(p.startNs, String(BigInt(minute) * 1000000000n));
      assert.equal(p.endNs, String(BigInt(end) * 1000000000n));
      tickReads++;
      return [
        { symbol: first.symbol, oi: 100000, mid: first.price },
        { symbol: second.symbol, oi: second.oi, mid: null },
        { symbol: third.symbol, oi: third.oi, mid: null },
      ];
    },
  } as unknown as Parameters<typeof readGex>[0];
  const result = await readGex(
    source,
    symbol,
    end,
    'near',
    new AbortController().signal,
  );
  assert.ok('snapshot' in result);
  assert.equal(tickReads, 1);
  assert.equal(result.snapshot.asOf, end);
  assert.equal(result.snapshot.covered, 3);
  assert.equal(result.snapshot.contracts, chain.length);
  const expected = calculateGex(
    chain.map((o) => ({
      ...o,
      oi: o === first ? 0 : o === second || o === third ? o.oi : null,
    })),
    [expiry],
    end,
    6400,
    6384,
  );
  assert.equal(result.snapshot.call, expected.call);
  assert.equal(result.snapshot.put, expected.put);
});
test('GEX route rejects unsupported, unregistered and malformed requests before market reads', async () => {
  const routes = marketViewRoutes(
    () =>
      ({
        config: { engine: 'tqsdk' },
        state: { viewInstrument: async () => null },
      }) as unknown as ReturnType<Parameters<typeof marketViewRoutes>[0]>,
  );
  for (const [query, status] of [
    ['symbol=SHFE.rb2612&asOf=1', 400],
    ['symbol=CFFEX.IM2612&asOf=1&scope=any', 400],
    ['symbol=CFFEX.IM2612&asOf=1', 404],
  ] as const)
    assert.equal((await routes.request('/gex?' + query)).status, status);
});

test('drawGexProfile anchors bars to the right edge extending leftward aligned with basis-projected prices', () => {
  const ops: string[] = [];
  const ctx = {
    save: () => ops.push('save'),
    restore: () => ops.push('restore'),
    beginPath: () => {},
    closePath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    arcTo: () => {},
    rect: () => {},
    stroke: () => ops.push('stroke'),
    fill: () => ops.push('fill'),
    setLineDash: () => {},
    fillText: () => ops.push('text'),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
  } as unknown as CanvasRenderingContext2D;
  const host = {
    series: {
      priceToCoordinate: (price: number) => 6800 - price,
    },
  } as unknown as Parameters<typeof drawGexProfile>[1];
  const width = 600;
  const height = 500;
  const bars = drawGexProfile(
    ctx,
    host,
    {
      strikes: [
        { strike: 6600, net: 2e8, covered: 2, contracts: 2 },
        { strike: 6500, net: 0, covered: 2, contracts: 2 },
        { strike: 6400, net: -1e8, covered: 2, contracts: 2 },
      ],
      basis: -16,
      callWall: 6600,
      putWall: 6400,
      flip: 6500,
    },
    width,
    height,
  );
  assert.equal(bars.length, 2);
  const expectedRight = width - 2;
  const expectedMaxLen = gexProfileWidth(width) - 10;
  assert.equal(bars[0].chartPrice, 6584);
  assert.equal(bars[0].cy, 6800 - 6584);
  assert.equal(Math.round(bars[0].x + bars[0].width), expectedRight);
  assert.equal(bars[0].width, expectedMaxLen);
  assert.equal(bars[1].chartPrice, 6384);
  assert.equal(Math.round(bars[1].x + bars[1].width), expectedRight);
  assert.equal(bars[1].width, expectedMaxLen / 2);
  assert.ok(ops.includes('fill'));
  assert.ok(ops.includes('text'));
});

test(
  'ClickHouse reads legacy quote OI, excludes the next minute, and persists Tq close OI after schema upgrade',
  { skip: process.env.QUANT_GEX_INTEGRATION !== '1' },
  async () => {
    const database = 'gex_test_' + randomUUID().replaceAll('-', '');
    const config = parseConfig({
      engine: 'tqsdk',
      tqUser: 'fixture',
      tqPassword: 'fixture',
      clickhouseUrl: 'http://127.0.0.1:18128',
      clickhouseDatabase: database,
      clickhouseUser: 'default',
      clickhousePassword: 'fixture-only',
      beforeOpenMinutes: 5,
      afterCloseMinutes: 5,
      flushSeconds: 2,
      pollSeconds: 5,
      historyBars: 100,
      maxSubscriptions: 20,
    });
    const store = new MarketStore(config),
      signal = new AbortController().signal;
    await store.request('CREATE DATABASE ' + database);
    try {
      await store.initialize();
      await store.request(
        'ALTER TABLE ' + store.table('bars') + ' DROP COLUMN openInterest',
      );
      await store.request(
        'CREATE TABLE ' +
          store.table('quant_instruments') +
          ' (engine String,symbol String,metadata String,version UInt64) ENGINE=ReplacingMergeTree(version) ORDER BY (engine,symbol)',
      );
      const instruments = chain.map((o) => ({
        engine: 'tqsdk',
        symbol: o.symbol,
        metadata: JSON.stringify({
          symbol: o.symbol,
          kind: 'option',
          expiryDay: o.expiry,
          optionRight: o.right,
          strike: o.strike,
          volumeMultiple: o.multiplier,
        }),
        version: 1,
      }));
      await store.request(
        'INSERT INTO ' +
          store.table('quant_instruments') +
          ' FORMAT JSONEachRow',
        {},
        instruments.map((i) => JSON.stringify(i)).join('\n'),
      );
      const quotes: Quote[] = chain.flatMap((o) =>
        [asOf - 1, asOf].map((time) => ({
          symbol: o.symbol,
          time,
          last: o.price,
          openInterest: time === asOf ? 500000 : o.oi,
          bid: o.price,
          ask: o.price,
          volume: 1,
          amount: null,
          preClose: null,
          open: null,
          high: null,
          low: null,
          underlying: 'SSE.000852',
        })),
      );
      await store.write(
        'tqsdk',
        quotes,
        [bar, { ...bar, symbol: 'SSE.000852', close: 6400 }],
        [],
      );
      const legacy = await readGex(store, symbol, asOf, 'near', signal);
      assert.ok('snapshot' in legacy);
      assert.equal(legacy.snapshot.covered, 10);
      assert.ok(Math.abs(legacy.snapshot.atmIv! - 22) < 0.001);
      assert.ok(legacy.snapshot.call! < 5_000_000);
      await store.initialize();
      await store.request(
        'CREATE TABLE ' +
          store.table('quant_leases') +
          ' (engine String,ownerId String,expiresAt Float64,version UInt64) ENGINE=ReplacingMergeTree(version) ORDER BY engine',
      );
      await store.request(
        'INSERT INTO ' +
          store.table('quant_leases') +
          " VALUES ('tqsdk','fixture',4102444800,1)",
      );
      const updated = chain.map((o) => ({
        ...bar,
        symbol: o.symbol,
        close: o.price!,
        openInterest: 0,
      }));
      await store.write('tqsdk', [], updated, [], 'fixture');
      const refreshed = await readGex(store, symbol, asOf, 'near', signal);
      assert.ok('snapshot' in refreshed);
      assert.equal(refreshed.snapshot.call, 0);
      assert.equal(refreshed.snapshot.covered, 10);
      assert.equal(refreshed.snapshot.flip, null);
    } finally {
      await store.request('DROP DATABASE ' + database);
    }
  },
);
