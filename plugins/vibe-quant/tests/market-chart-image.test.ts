import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RequestContext } from '@mastra/core/request-context';
import { noopObserve } from '@mastra/core/tools';
import type { PluginContext } from '@app/plugin-sdk/server';
import { isToolUIPart, type UIMessage } from 'ai';
import {
  ChartIndicatorsTool,
  MarketChartImageTool,
} from '../mastra/tools/market-chart.js';
import type { QuantDependencies } from '../mastra/tools/context.js';
import { readChartExtras } from '../server/chart-image/context.js';
import { historicalInstrument } from '../server/symbols.js';
import type { MarketStore } from '../server/clickhouse.js';
import type { TradeReader } from '../server/trades/service.js';
import type { QuantConfig } from '../server/config.js';
import type { Bar } from '../shared.js';
import { projectTurn } from '../../../apps/server/src/modules/threads/turn-projection.js';
import { readThreadMedia } from '../../../apps/server/src/modules/threads/overview-media.js';
import { getToolAttachments } from '../../../apps/web/src/components/chat/tool-attachments.js';

const symbol = 'CFFEX.IM2512';
const first = Date.parse('2025-12-02T09:30:00+08:00') / 1000;
const bars: Bar[] = Array.from({ length: 340 }, (_, i) => ({
  symbol,
  duration: 60,
  time: first + (i - 300) * 60,
  open: 6400 + i,
  high: 6408 + i,
  low: 6395 + i,
  close: 6400 + i + (i % 2 ? 4 : -2),
  volume: 700 + i,
}));

async function fixture(read: QuantDependencies['market']['bars']) {
  const context = {
    runtime: {
      paths: { pluginRoot: fileURLToPath(new URL('..', import.meta.url)) },
    },
    assertEnabled: async () => {},
    database: { query: async () => [{ role: 'user', banned: false }] },
  } as unknown as PluginContext;
  const deps = {
    config: { engine: 'tqsdk' },
    market: { bars: read },
    state: { instrument: async () => undefined },
    chartExtras: async () => ({ warnings: [] }),
  } as unknown as QuantDependencies;
  const image = new MarketChartImageTool(context, () => deps);
  const catalog = new ChartIndicatorsTool(context, () => deps);
  const [imageTool] = await image.getTools();
  const [catalogTool] = await catalog.getTools();
  assert.ok('execute' in catalogTool && catalogTool.execute);
  assert.ok('execute' in imageTool && imageTool.execute);
  const requestContext = new RequestContext();
  requestContext.set('userId', 'reader');
  const execution = { requestContext, observe: noopObserve };
  return {
    requestContext,
    imageTool,
    image,
    deps,
    indicators: () => catalogTool.execute!({}, execution),
    chart: (input: object, abortSignal?: AbortSignal) =>
      imageTool.execute!({ symbol, ...input }, { ...execution, abortSignal }),
  };
}

test('catalog describes all chart indicators; invalid requests, access and cancellation stop reads', async () => {
  let reads = 0;
  const f = await fixture(async () => {
    reads++;
    return [];
  });
  const catalog = await f.indicators();
  const ids = catalog.indicators.map((d: { id: string }) => d.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of [
    'ma',
    'orb',
    'smc',
    'logisticSr',
    'srChannel',
    'volumeProfile',
    'volume',
    'macd',
    'rsi',
    'rollingBasis',
  ])
    assert.ok(ids.includes(id));
  for (const indicator of catalog.indicators) {
    assert.ok(
      indicator.name && indicator.description && indicator.durations.length,
    );
    assert.ok(['main', 'sub'].includes(indicator.type));
  }
  for (const [input, error] of [
    [{ duration: 77 }, 'INVALID_DURATION'],
    [{ start: '2026-02-29' }, 'INVALID_RANGE'],
    [{ start: '2025-12-02 10:00', end: '2025-12-02 09:59' }, 'INVALID_RANGE'],
    [{ end: '2025-12-02 24:03' }, 'INVALID_RANGE'],
    [{ indicators: ['typo'] }, 'UNKNOWN_INDICATOR'],
    [{ duration: 86400, indicators: ['orb'] }, 'UNSUPPORTED_INDICATOR_PERIOD'],
    [
      { duration: 300, indicators: ['rollingBasis'] },
      'UNSUPPORTED_INDICATOR_PERIOD',
    ],
  ] as const)
    assert.equal((await f.chart(input)).error, error);
  assert.equal(
    (await f.chart({}, AbortSignal.abort())).message,
    '用户中止了操作',
  );
  f.requestContext.delete('userId');
  assert.equal((await f.chart({})).error, 'UNAUTHORIZED');
  assert.equal((await f.indicators()).error, 'UNAUTHORIZED');
  assert.equal(reads, 0);
});

test('Shanghai range uses inclusive bar starts, complete derived candles and explicit limits', async () => {
  const queries: unknown[] = [];
  const f = await fixture(async (_engine, _symbol, _duration, query) => {
    queries.push(query);
    return [];
  });
  const day = Date.parse('2025-12-02T00:00:00+08:00') / 1000;
  assert.equal(
    (await f.chart({ start: '2025-12-02' })).error,
    'NO_MARKET_DATA',
  );
  await f.chart({
    duration: 180,
    start: '2025-12-02 09:30',
    end: '2025-12-02 09:31:30',
  });
  await f.chart({ duration: 2592000, start: '2025-12-01', end: '2025-12-02' });
  await f.chart({});
  assert.deepEqual(queries, [
    { after: day - 1, before: day + 86400, order: 'desc', limit: 1001 },
    { after: first - 1, before: first + 180, order: 'desc', limit: 1001 },
    {
      after: day - 86400 - 1,
      before: Date.parse('2026-01-01T00:00:00+08:00') / 1000,
      order: 'desc',
      limit: 1001,
    },
    { after: undefined, before: undefined, order: 'desc', limit: 120 },
  ]);
  const over = await fixture(async () => Array(1001).fill(bars[0]));
  assert.equal(
    (await over.chart({ start: '2025-12-01' })).error,
    'RANGE_TOO_LARGE',
  );
});

test('chart context explains absent external series and honors a historical cutoff', async () => {
  const extras = await readChartExtras(
    {} as MarketStore,
    { engine: 'tdx' } as QuantConfig,
    {} as TradeReader,
    {
      bars: bars.slice(-4).map((b) => ({ ...b, symbol: 'SSE.000852' })),
      indicators: ['volumeProfile', 'rollingBasis'],
      instrument: historicalInstrument('SSE.000852'),
      asOf: bars.at(-1)!.time + 60,
      signal: new AbortController().signal,
    },
  );
  assert.ok(
    extras.warnings.some((message) => message.includes('完整成交量分布')),
  );
  assert.ok(extras.warnings.some((message) => message.includes('现货配对')));
});

test(
  'actual PNG goes to the model and is retrievable from the chat attachment after reload',
  {
    skip: !process.env.QUANT_CHART_RENDER_TEST,
  },
  async () => {
    const f = await fixture(async (_engine, _symbol, _duration, query) => {
      assert.ok(query && typeof query === 'object');
      return bars
        .filter(
          (b) =>
            b.time > (query.after ?? 0) && b.time < (query.before ?? Infinity),
        )
        .slice(-query.limit!);
    });
    const visible = bars.slice(300);
    const store = {
      bars: async (_engine, s) =>
        visible.map((b) => ({
          ...b,
          symbol: s,
          close: b.close + (s === symbol ? 0 : 10),
        })),
    } as MarketStore;
    const trades = {
      readDay: async () => ({
        date: '2025-12-02',
        isFinal: true,
        trades: visible.map((b) => ({
          time: b.time,
          price: b.close,
          size: 2,
          side: 'buy',
        })),
      }),
    } as unknown as TradeReader;
    f.deps.chartExtras = async (request) => {
      const result = await readChartExtras(
        store,
        f.deps.config,
        trades,
        request,
      );
      assert.equal(result.volumeProfile?.segments.length, 1);
      assert.equal(result.basis?.length, visible.length);
      return result;
    };
    const out = await f.chart({
      start: '2025-12-02 09:30',
      end: '2025-12-02',
      indicators: [
        'MA',
        'volume',
        'macd',
        'rsi',
        'smc',
        'orb',
        'srChannel',
        'logisticSr',
        'rollingBasis',
        'volumeProfile',
        'ma',
      ],
    });
    assert.equal(out.ok, true, JSON.stringify(out.error));
    assert.equal(out.count, 40);
    assert.equal(out.warmup_bars, 300);
    assert.equal(out.first_bar, '2025-12-02 09:30');
    assert.equal(out.last_bar, '2025-12-02 10:09');
    assert.equal(out.indicators.length, 10);
    const bytes = Buffer.from(out.content[1].data, 'base64');
    assert.deepEqual(
      [...bytes.subarray(0, 8)],
      [137, 80, 78, 71, 13, 10, 26, 10],
    );
    assert.equal(bytes.readUInt32BE(16), 1280);
    assert.ok(bytes.readUInt32BE(20) > 800);
    assert.ok('toModelOutput' in f.imageTool && f.imageTool.toModelOutput);
    const model = f.imageTool.toModelOutput(out);
    assert.equal(model.value[1].type, 'image-data');
    assert.equal(model.value[1].data, out.content[1].data);
    const messages: UIMessage[] = [
      {
        id: 'message',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolCallId: 'call',
            toolName: f.image.id,
            state: 'output-available',
            input: {},
            output: out,
          },
        ],
      },
    ];
    const projection = projectTurn(messages, {
      turnId: 'turn',
      threadId: 'thread',
      forceRender: () => f.image.forceRender,
    });
    assert.ok(!JSON.stringify(projection.parts).includes(out.content[1].data));
    const [attachment] = getToolAttachments(
      projection.parts.filter(isToolUIPart),
      'thread',
    );
    const url = new URL(attachment.url, 'http://localhost');
    assert.equal(url.pathname, '/api/threads/thread/turns/turn/media');
    const media = readThreadMedia(messages, {
      messageId: url.searchParams.get('messageId')!,
      toolCallId: url.searchParams.get('toolCallId')!,
      contentIndex: Number(url.searchParams.get('contentIndex')),
    });
    assert.equal(media.mediaType, 'image/png');
    assert.deepEqual(media.data, bytes);
  },
);
