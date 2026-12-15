import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  IChartApi,
  ISeriesApi,
  ISeriesPrimitive,
  IPrimitivePaneRenderer,
} from 'lightweight-charts';
import { IndicatorRenderer } from '../web/indicators/renderer';
import { parsePreferences } from '../web/indicators/preferences';
import type { Bar } from '../shared';
import { buildPriceProfile, profileRangeStart } from '../volume-profile';
import type { IndicatorDashboard } from '../web/indicators/types';

function harness(candles = true, precision = 2) {
  const primitives = new Set<ISeriesPrimitive>();
  const writes: { time: number; color?: string; wickColor?: string }[][] = [];
  const warnings: string[][] = [];
  const dashboards: IndicatorDashboard[][] = [];
  let additions = 0;
  let removals = 0;
  let range = { from: 5, to: 30 };
  const chart = {
    timeScale: () => ({
      getVisibleLogicalRange: () => range,
      setVisibleLogicalRange: (value: typeof range) => {
        range = value;
      },
      logicalToCoordinate: (index: number) => index * 10,
    }),
    panes: () => [{ setPreserveEmptyPane() {} }],
    addPane: () => {
      throw new Error('SMC must not create an extra pane');
    },
    removeSeries: () => {
      throw new Error('SMC must not create or remove price series');
    },
  } as unknown as IChartApi;
  const series = {
    seriesType: () => (candles ? 'Candlestick' : 'Line'),
    priceToCoordinate: (price: number) => 300 - price * 10,
    getPane: () => ({ getHeight: () => 400 }),
    attachPrimitive: (primitive: ISeriesPrimitive) => {
      additions++;
      primitives.add(primitive);
      primitive.attached?.({ chart, series, requestUpdate() {} } as Parameters<
        NonNullable<typeof primitive.attached>
      >[0]);
    },
    detachPrimitive: (primitive: ISeriesPrimitive) => {
      removals++;
      primitive.detached?.();
      primitives.delete(primitive);
    },
    setData: (data: (typeof writes)[number]) => writes.push(data),
  } as unknown as ISeriesApi<'Candlestick'>;
  const preferences = parsePreferences(null);
  for (const [id, preference] of Object.entries(preferences))
    preference.visible = id === 'smc';
  preferences.smc.parameters.swingsLengthInput = 10;
  preferences.smc.parameters.showSwingOrderBlocksInput = true;
  const renderer = new IndicatorRenderer(
    chart,
    { type: 'price', precision, minMove: 10 ** -precision },
    60,
    series,
    (value) => warnings.push(value),
    (value) => dashboards.push(value),
  );
  return {
    renderer,
    preferences,
    primitives,
    writes,
    warnings,
    dashboards,
    counts: () => ({ additions, removals }),
    range: () => range,
    pan: (from: number, to: number) => {
      range = { from, to };
      for (const primitive of primitives) primitive.updateAllViews?.();
    },
  };
}

const bar = (
  index: number,
  close: number,
  high = close + 1,
  low = close - 1,
): Bar => ({
  symbol: 'TEST',
  duration: 60,
  time: 1700000040 + index * 60,
  open: close,
  close,
  high,
  low,
  volume: 1,
});
const bars = [
  bar(0, 5.5, 6, 5),
  ...Array.from({ length: 10 }, (_, i) => bar(i + 1, 10)),
  bar(11, 19, 20, 18),
  ...Array.from({ length: 10 }, (_, i) => bar(i + 12, 10)),
  bar(22, 21),
];

function draw(primitive: ISeriesPrimitive, width = 500) {
  const labels: string[] = [];
  const positions: { x: number; y: number }[] = [];
  let boxes = 0;
  const target = {
    useMediaCoordinateSpace: (fn: (scope: unknown) => void) =>
      fn({
        mediaSize: { width, height: 400 },
        context: {
          save() {},
          restore() {},
          beginPath() {},
          closePath() {},
          fill() {},
          rect() {},
          clip() {},
          setLineDash() {},
          moveTo() {},
          lineTo() {},
          stroke() {},
          strokeRect() {},
          measureText(text: string) {
            return { width: text.length * 6 };
          },
          fillRect() {
            boxes++;
          },
          strokeText() {},
          fillText(text: string, x: number, y: number) {
            labels.push(text);
            positions.push({ x, y });
          },
        },
      }),
  } as unknown as Parameters<IPrimitivePaneRenderer['draw']>[0];
  const renderer = primitive.paneViews!()[0].renderer()!;
  renderer.drawBackground?.(target);
  renderer.draw(target);
  return { labels, positions, boxes };
}

test('SMC reconciles one primitive, paints BOS and boxes, withdraws revised signals, preserves viewport and detaches', () => {
  const h = harness();
  h.renderer.update(bars, h.preferences);
  const primitive = [...h.primitives][0];
  assert.ok(draw(primitive).labels.includes('BOS'));
  assert.ok(draw(primitive).boxes > 0);
  h.renderer.update(bars, h.preferences);
  assert.deepEqual(h.counts(), { additions: 1, removals: 0 });
  assert.equal(h.warnings.length, 1);
  h.renderer.update([...bars.slice(0, -1), bar(22, 19)], h.preferences);
  assert.equal(draw(primitive).labels.includes('BOS'), false);
  assert.deepEqual(h.range(), { from: 5, to: 30 });
  const hidden = {
    ...h.preferences,
    smc: { ...h.preferences.smc, visible: false },
  };
  h.renderer.update(bars, hidden);
  assert.equal(h.primitives.size, 0);
  assert.deepEqual(h.warnings.at(-1), []);
  h.renderer.update(bars, h.preferences);
  h.renderer.dispose();
  assert.deepEqual(h.counts(), { additions: 2, removals: 2 });
});

test('candle tinting aligns with chart labels and restores base candles after hiding', () => {
  const h = harness();
  h.preferences.smc.parameters.showTrendInput = true;
  h.renderer.update(bars, h.preferences);
  assert.equal(h.writes.at(-1)![0].time, bars[0].time + 60);
  assert.ok(h.writes.at(-1)!.every((p) => p.color && p.wickColor === p.color));
  h.renderer.update(bars, {
    ...h.preferences,
    smc: { ...h.preferences.smc, visible: false },
  });
  assert.ok(
    h.writes
      .at(-1)!
      .every((p) => p.color === undefined && p.wickColor === undefined),
  );
  assert.deepEqual(h.range(), { from: 5, to: 30 });
  h.renderer.dispose();
});

test('intraday line charts skip SMC without erasing its saved preference', () => {
  const h = harness(false);
  h.renderer.update(bars, h.preferences);
  assert.equal(h.primitives.size, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.preferences.smc.visible, true);
  h.renderer.dispose();
});

test('ORB paints entries and dashboards in place, withdraws revisions and hides on line charts', () => {
  const start = Date.parse('2026-10-27T09:30:00+08:00') / 1000;
  const data = Array.from({ length: 33 }, (_, index) => ({
    ...bar(index, index === 32 ? 21 : 10),
    time: start + (index - 1) * 60,
  }));
  for (const candles of [true, false]) {
    const h = harness(candles);
    h.preferences.smc.visible = false;
    h.preferences.orb.visible = true;
    h.preferences.orb.parameters.sensitivity = 'High';
    h.renderer.update(data, h.preferences);
    assert.equal(h.primitives.size, candles ? 1 : 0);
    assert.equal(h.dashboards.at(-1)?.length, candles ? 2 : 0);
    if (candles) {
      const primitive = [...h.primitives][0];
      assert.ok(draw(primitive).labels.includes('Buy'));
      h.renderer.update(
        [...data.slice(0, -1), { ...data[32], close: 10, open: 10, low: 9 }],
        h.preferences,
      );
      assert.equal(draw(primitive).labels.includes('Buy'), false);
      assert.deepEqual(h.counts(), { additions: 1, removals: 0 });
    }
    assert.deepEqual(h.range(), { from: 5, to: 30 });
    h.renderer.update(data, {
      ...h.preferences,
      orb: { ...h.preferences.orb, visible: false },
    });
    assert.equal(h.primitives.size, 0);
    assert.deepEqual(h.dashboards.at(-1), []);
    assert.deepEqual(h.warnings.at(-1) ?? [], []);
    h.renderer.dispose();
  }
});

test('volume profile refreshes asynchronous context without resetting the chart and detaches when hidden', () => {
  const h = harness();
  h.preferences.smc.visible = false;
  h.preferences.volumeProfile.visible = true;
  h.renderer.update(bars, h.preferences);
  const primitive = [...h.primitives][0];
  assert.equal(draw(primitive).boxes, 0);
  assert.deepEqual(primitive.priceAxisViews!(), []);
  const context = {
    volumeProfile: {
      source: 'fixture',
      warnings: [],
      segments: [
        {
          start: profileRangeStart(bars[0].time, 86400),
          end: bars.at(-1)!.time + 60,
          profile: buildPriceProfile(
            [{ price: 10, size: 20, side: 'unknown' }],
            30,
            70,
          )!,
        },
      ],
    },
  };
  h.renderer.update(bars, h.preferences, context);
  const rendered = draw(primitive, 200);
  assert.equal(rendered.boxes, 1);
  assert.deepEqual(rendered.labels, [
    'VAH 10.00',
    'POC 10.00',
    'VWAP 10.00',
    'VAL 10.00',
  ]);
  assert.deepEqual(
    primitive.priceAxisViews!().map((v) => v.text()),
    ['10.00'],
  );
  for (const [i, { x, y }] of rendered.positions.entries()) {
    assert.ok(x <= 200 && x >= rendered.labels[i].length * 6);
    if (i) assert.ok(y - rendered.positions[i - 1].y >= 12);
  }
  assert.deepEqual(h.range(), { from: 5, to: 30 });
  h.renderer.update(bars, h.preferences, {
    volumeProfile: { ...context.volumeProfile, segments: [] },
  });
  assert.equal(draw(primitive).boxes, 0);
  assert.deepEqual(draw(primitive).labels, []);
  assert.deepEqual(primitive.priceAxisViews!(), []);
  h.renderer.update(
    bars,
    {
      ...h.preferences,
      volumeProfile: { ...h.preferences.volumeProfile, visible: false },
    },
    context,
  );
  assert.equal(h.primitives.size, 0);
  h.renderer.dispose();
  assert.deepEqual(h.counts(), { additions: 1, removals: 1 });
});

test('volume profile line labels and Y axis share the main chart price precision', () => {
  const h = harness(true, 3);
  h.preferences.smc.visible = false;
  h.preferences.volumeProfile.visible = true;
  const profile = buildPriceProfile(
    [
      { price: 10, size: 1, side: 'buy' },
      { price: 12.5, size: 2, side: 'sell' },
    ],
    2,
    70,
  )!;
  h.renderer.update(bars, h.preferences, {
    volumeProfile: {
      source: 'fixture',
      warnings: [],
      segments: [
        {
          start: profileRangeStart(bars[0].time, 86400),
          end: bars.at(-1)!.time + 60,
          profile,
        },
      ],
    },
  });
  const primitive = [...h.primitives][0];
  assert.deepEqual(draw(primitive).labels, [
    'VAH 12.500',
    'POC 11.875',
    'VWAP 11.667',
    'VAL 10.000',
  ]);
  const views = primitive.priceAxisViews!();
  assert.equal(primitive.priceAxisViews!(), views);
  assert.deepEqual(
    views.map((v) => [v.text(), v.coordinate(), v.backColor()]),
    [
      ['11.875', 300 - profile.poc * 10, '#8e44ad'],
      ['12.500', 300 - profile.vah * 10, '#b97500'],
      ['10.000', 300 - profile.val * 10, '#b97500'],
      ['11.667', 300 - profile.vwap * 10, '#2980b9'],
    ],
  );
  h.renderer.dispose();
  assert.deepEqual(primitive.priceAxisViews!(), []);
});

test('volume profile axis follows the rightmost visible interval when panning', () => {
  const h = harness();
  h.preferences.smc.visible = false;
  h.preferences.volumeProfile.visible = true;
  const start = profileRangeStart(bars[0].time, 86400);
  const segments = [10, 10.1].map((price, index) => ({
    start: start + index * 86400,
    end: start + (index + 1) * 86400,
    profile: buildPriceProfile([{ price, size: 1, side: 'buy' }], 30, 70)!,
  }));
  const context = {
    volumeProfile: { source: 'fixture', warnings: [], segments },
  };
  const nextDay = bars.map((b) => ({ ...b, time: b.time + 86400 }));
  h.pan(0, 1);
  h.renderer.update([bars[0], nextDay[0]], h.preferences, context);
  const primitive = [...h.primitives][0];
  const crowded = draw(primitive);
  assert.equal(crowded.boxes, 2);
  assert.deepEqual(crowded.labels, [
    'VAH 10.10',
    'POC 10.10',
    'VWAP 10.10',
    'VAL 10.10',
  ]);
  const prices = () => primitive.priceAxisViews!().map((v) => v.text());
  assert.deepEqual(prices(), ['10.10']);
  h.pan(0, 30);
  h.renderer.update([...bars, ...nextDay], h.preferences, context);
  assert.deepEqual(draw(primitive).labels, [
    ...crowded.labels,
    'VAH 10.00',
    'POC 10.00',
    'VWAP 10.00',
    'VAL 10.00',
  ]);
  assert.deepEqual(prices(), ['10.10']);
  h.pan(0, bars.length - 1);
  assert.deepEqual(prices(), ['10.00']);
  h.pan(50, 60);
  assert.deepEqual(prices(), []);
  h.renderer.dispose();
});

test('ATM IV renders as a background area on the left percent axis and hides left axis when disabled', () => {
  const created: {
    options: Record<string, unknown>;
    applied: Record<string, unknown>[];
    orders: number[];
    data: unknown[];
  }[] = [];
  const leftScaleStates: boolean[] = [];
  let removed = 0;
  const chart = {
    timeScale: () => ({
      getVisibleLogicalRange: () => ({ from: 0, to: 10 }),
      setVisibleLogicalRange() {},
    }),
    applyOptions: (opts: { leftPriceScale?: { visible?: boolean } }) => {
      if (opts.leftPriceScale?.visible !== undefined)
        leftScaleStates.push(opts.leftPriceScale.visible);
    },
    panes: () => [
      {
        setPreserveEmptyPane() {},
        addSeries: (_ctor: unknown, options: Record<string, unknown>) => {
          const rec = {
            options,
            applied: [] as Record<string, unknown>[],
            orders: [] as number[],
            data: [] as unknown[],
          };
          created.push(rec);
          return {
            applyOptions: (o: Record<string, unknown>) => rec.applied.push(o),
            setSeriesOrder: (order: number) => rec.orders.push(order),
            setData: (d: unknown[]) => {
              rec.data = d;
            },
          };
        },
      },
    ],
    addPane: () => {
      throw new Error('ATM IV must render on the main pane');
    },
    removeSeries: () => {
      removed++;
    },
  } as unknown as IChartApi;
  const series = {
    seriesType: () => 'Candlestick',
    attachPrimitive() {},
    detachPrimitive() {},
    setData() {},
  } as unknown as ISeriesApi<'Candlestick'>;
  const preferences = parsePreferences(null);
  for (const [id, pref] of Object.entries(preferences))
    pref.visible = id === 'atmIv';
  const renderer = new IndicatorRenderer(
    chart,
    { type: 'price', precision: 2, minMove: 0.01 },
    60,
    series,
  );
  const ctx = {
    atmIv: new Map([
      [bars[0].time, { time: bars[0].time, iv: 21.5, expiry: '2026-12-18' }],
      [bars[1].time, { time: bars[1].time, iv: 22.1, expiry: '2026-12-18' }],
    ]),
  };
  renderer.update(bars.slice(0, 3), preferences, ctx);
  assert.equal(created.length, 1);
  assert.equal(created[0].options.priceScaleId, 'left');
  const fmt = (
    created[0].options.priceFormat as { formatter: (v: number) => string }
  ).formatter;
  assert.equal(fmt(21.5), '21.50%');
  assert.deepEqual(created[0].orders, [0]);
  assert.deepEqual(leftScaleStates, [true]);

  renderer.update(
    bars.slice(0, 3),
    { ...preferences, atmIv: { ...preferences.atmIv, visible: false } },
    ctx,
  );
  assert.equal(removed, 1);
  assert.deepEqual(leftScaleStates, [true, false]);
  renderer.dispose();
});
