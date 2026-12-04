import type { IndicatorDefinition } from '../types.js';

export const footprintIndicator: IndicatorDefinition = {
  id: 'footprint',
  type: 'main',
  name: 'Footprint 成交气泡',
  contextKey: 'footprint',
  requiresCandles: true,
  defaultVisible: false,
  description:
    '按每根 K 线、每个成交价分别汇总通达信分笔。左侧绿色为主动卖，右侧红色为主动买。大额成交用气泡突出，面积按当前可见成交量缩放。悬停气泡可读该价位的手数。',
  parameters: [
    {
      key: 'minimum',
      type: 'number',
      label: '最小气泡成交量（手）',
      description:
        '0 为自动突出大额成交，小额显示为点。填写正数可只显示达到该手数的气泡。',
      default: 0,
      min: 0,
      integer: true,
      step: 1,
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
      label: '在气泡内显示手数',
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
