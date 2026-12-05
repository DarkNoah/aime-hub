import type { IndicatorDefinition } from '../types.js';

export const footprintIndicator: IndicatorDefinition = {
  id: 'footprint',
  type: 'main',
  name: 'Footprint 成交气泡',
  contextKey: 'footprint',
  requiresCandles: true,
  defaultVisible: false,
  description:
    '按每根 K 线和成交价汇总主动成交量。国内品种使用通达信分笔，Binance BTC、ETH 使用聚合成交，数量以基础币计。左侧绿色为主动卖，右侧红色为主动买。',
  parameters: [
    {
      key: 'minimum',
      type: 'number',
      label: '最小气泡成交量',
      description:
        '0 为自动突出大额成交，小额显示为点。填写正数可只显示达到该数量的气泡。',
      default: 0,
      min: 0,
      step: 0.01,
    },
    {
      key: 'diameter',
      type: 'number',
      label: '最大气泡直径（像素）',
      default: 56,
      min: 16,
      max: 120,
      integer: true,
      step: 1,
    },
    {
      key: 'numbers',
      type: 'boolean',
      label: '在气泡内显示成交量',
      default: true,
    },
  ],
  render: () => [],
  renderOverlay(bars, parameters, _duration, context) {
    const data = context?.footprint;
    if (!data?.bars.length) return { drawings: [], warnings: data?.warnings };
    const indices = new Map(bars.map((b, i) => [b.time, i]));
    return {
      warnings: data.warnings,
      drawings: [],
      footprint: {
        columns: data.bars.flatMap((b) => {
          const index = indices.get(b.time);
          return index === undefined ? [] : [{ ...b, index }];
        }),
        diameter: Number(parameters.diameter),
        minimum: Number(parameters.minimum),
        numbers: !!parameters.numbers,
      },
    };
  },
};
