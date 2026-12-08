import { marketEngine } from '../../server/market-engines.js';
import { createTool } from '@mastra/core/tools';
import { PluginTool, type PluginContext } from '@app/plugin-sdk/server';
import { z } from 'zod';
import { CHART_DURATIONS, durationLabel } from '../../shared.js';
import { derivedPeriod, nextPeriodStart } from '../../server/bar-periods.js';
import { chartIndicators } from '../../server/chart-image/indicators.js';
import { renderChartImage } from '../../server/chart-image/render.js';
import { historicalInstrument } from '../../server/symbols.js';
import { symbol } from '../../server/strategies/schema.js';
import { readoutTime } from '../../web/readout-format.js';
import { quantToolContext, type QuantDependencies } from './context.js';

const MAX_BARS = 1000;
const inputSchema = z.object({
  symbol: z.string().describe('完整标的代码，可用 instrument_search 查询'),
  duration: z
    .number()
    .default(60)
    .describe(`K 线周期（秒）：${CHART_DURATIONS.join('、')}`),
  start: z
    .string()
    .optional()
    .describe(
      '北京时间 YYYY-MM-DD 或 YYYY-MM-DD HH:mm[:ss]，按 K 线起始时刻筛选。只填 start 时画到当日结束。',
    ),
  end: z
    .string()
    .optional()
    .describe(
      '北京时间，格式同 start，含指定时刻；只填日期时含全天。省略 start 时取截至 end 的最近 120 根。',
    ),
  indicators: z
    .array(z.string())
    .optional()
    .describe(
      '可选指标 ID 数组，使用 chart_indicators 返回的 ID 和默认参数，例如 ["ma","volume","macd"]。',
    ),
});

function beijingTime(input: string, end: boolean) {
  const match =
    /^(\d{4}-\d{2}-\d{2})(?:[ T]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?)?$/.exec(
      input.trim(),
    );
  if (!match || !z.iso.date().safeParse(match[1]).success) return NaN;
  const seconds =
    Date.parse(
      `${match[1]}T${match[2] ?? '00'}:${match[3] ?? '00'}:${match[4] ?? '00'}+08:00`,
    ) / 1000;
  return seconds > 0 ? seconds + (end ? (match[2] ? 1 : 86400) : 0) : NaN;
}

export class ChartIndicatorsTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    super(
      createTool({
        id: 'plugin_vibe_quant_chart_indicators',
        title: '列出行情图指标',
        description:
          '列出 market_chart_image 当前可绘制的指标 ID、名称、主图或副图、指标说明和适用周期（秒）。图片工具采用各指标默认参数。',
        inputSchema: z.object({}),
        execute: (_input, execution) =>
          run(execution, async () => ({ indicators: chartIndicators })),
      }),
    );
  }
}

export class MarketChartImageTool extends PluginTool {
  override readonly forceRender = true;

  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    super(
      createTool({
        id: 'plugin_vibe_quant_market_chart_image',
        title: '获取行情图片',
        description: `用标的对应行情引擎的 K 线生成 PNG 图片。按标的、周期和北京时间区间绘图，可叠加 chart_indicators 中的主图或副图指标。不指定起点时取最近 120 根，明确范围最多 ${MAX_BARS} 根。返回图片、实际覆盖和指标提示。`,
        inputSchema,
        execute: (input, execution) =>
          run(execution, async (deps, _actor, signal) => {
            const code = symbol.parse(input.symbol.trim());
            const duration = input.duration;
            if (!CHART_DURATIONS.some((d) => d === duration))
              return {
                ok: false,
                error: 'INVALID_DURATION',
                message: `可用周期（秒）：${CHART_DURATIONS.join('、')}`,
              };
            const start =
              input.start === undefined
                ? undefined
                : beijingTime(input.start, false);
            const endInput = input.end ?? input.start?.trim().slice(0, 10);
            const end =
              endInput === undefined ? undefined : beijingTime(endInput, true);
            if (
              Number.isNaN(start) ||
              Number.isNaN(end) ||
              (start !== undefined && end !== undefined && end <= start)
            )
              return {
                ok: false,
                error: 'INVALID_RANGE',
                message:
                  '请提供有效的北京时间范围，结束时间须等于或晚于起始时间。',
              };
            const indicators = new Set<string>();
            for (const value of input.indicators ?? []) {
              const indicator = chartIndicators.find(
                (d) => d.id.toLowerCase() === value.trim().toLowerCase(),
              );
              if (!indicator)
                return {
                  ok: false,
                  error: 'UNKNOWN_INDICATOR',
                  message: `未知指标 ${value}，请用 chart_indicators 查询。`,
                };
              if (!indicator.durations.some((d) => d === duration))
                return {
                  ok: false,
                  error: 'UNSUPPORTED_INDICATOR_PERIOD',
                  message: `${indicator.name}支持的周期（秒）：${indicator.durations.join('、')}`,
                };
              indicators.add(indicator.id);
            }
            const { market, config, state } = deps;
            const engine = marketEngine(config, code);
            const rows = await market.bars(engine, code, duration, {
              after: start === undefined ? undefined : start - 1,
              before:
                end !== undefined && derivedPeriod(duration, undefined, engine)
                  ? nextPeriodStart(end - 1, duration, code)
                  : end,
              order: 'desc',
              limit: start === undefined ? 120 : MAX_BARS + 1,
            });
            signal?.throwIfAborted();
            if (!rows.length)
              return {
                ok: false,
                error: 'NO_MARKET_DATA',
                message: `${code} 在所选周期及范围内没有已采集的 K 线。`,
              };
            if (rows.length > MAX_BARS)
              return {
                ok: false,
                error: 'RANGE_TOO_LARGE',
                message: `区间超过 ${MAX_BARS} 根 K 线，请缩短范围或使用更长周期。`,
              };
            const ids = [...indicators];
            const [instrument, warmup] = await Promise.all([
              state.instrument(engine, code),
              ids.some(
                (id) =>
                  ![
                    'volume',
                    'volumeProfile',
                    'footprint',
                    'rollingBasis',
                    'gex',
                    'atmIv',
                  ].includes(id),
              )
                ? market.bars(engine, code, duration, {
                    before: rows[0].time,
                    order: 'desc',
                    limit: 300,
                  })
                : [],
            ]);
            signal?.throwIfAborted();
            const active = signal ?? new AbortController().signal;
            const extras = await deps.chartExtras({
              bars: rows,
              indicators: ids,
              instrument: instrument ?? historicalInstrument(code),
              asOf: Math.min(end ?? Infinity, Date.now() / 1000),
              signal: active,
            });
            active.throwIfAborted();
            const rendered = await renderChartImage(
              context.runtime.paths.pluginRoot,
              {
                ...extras,
                symbol: code,
                name: instrument?.name,
                priceTick: instrument?.priceTick,
                duration,
                engine: engine,
                bars: [...warmup, ...rows],
                firstVisible: warmup.length,
                indicators: ids,
              },
              active,
            ).catch(() => {
              active.throwIfAborted();
              return undefined;
            });
            if (!rendered)
              return {
                ok: false,
                error: 'CHART_RENDER_FAILED',
                message:
                  '行情已读取，PNG 渲染失败。请重试或检查服务端 Chromium 是否可用。',
              };
            const { png, warnings } = rendered;
            const summary = {
              engine: engine,
              symbol: code,
              duration,
              timezone: 'Asia/Shanghai',
              first_bar: readoutTime(rows[0].time),
              last_bar: readoutTime(rows.at(-1)!.time),
              count: rows.length,
              warmup_bars: warmup.length,
              indicators: ids,
              warnings,
            };
            return {
              ok: true,
              ...summary,
              content: [
                { type: 'text' as const, text: JSON.stringify(summary) },
                {
                  type: 'image' as const,
                  mimeType: 'image/png',
                  filename: `${code}-${durationLabel(duration)}.png`,
                  data: png.toString('base64'),
                },
              ],
            };
          }),
        toModelOutput: (output) =>
          output &&
          typeof output === 'object' &&
          'content' in output &&
          Array.isArray(output.content)
            ? {
                type: 'content',
                value: output.content.map(
                  (
                    part:
                      | { type: 'image'; data: string; mimeType: string }
                      | { type: 'text'; text: string },
                  ) =>
                    part.type === 'image'
                      ? {
                          type: 'image-data',
                          data: part.data,
                          mediaType: part.mimeType,
                        }
                      : part,
                ),
              }
            : { type: 'json', value: output },
      }),
    );
  }
}
