import { points } from '../calculations.js';
import type { IndicatorDefinition } from '../types.js';

export const atmIvIndicator: IndicatorDefinition = {
  id: 'atmIv',
  type: 'main',
  name: '平值隐波（ATM IV）',
  defaultVisible: false,
  contextKey: 'atmIv',
  priceFormat: 'percent',
  precision: 2,
  description:
    '采用双 Y 轴背景叠加法在主图绘制每个时间点的平值隐含波动率曲线（左轴显示 %），取最接近远期价格的两个行权价隐波按距离加权平均。支持上证 50、沪深 300、中证 1000 指数及对应期货和主连（需天勤期权数据），以及 Binance BTC、ETH。',
  parameters: [
    {
      key: 'scope',
      label: '到期月份',
      type: 'select',
      default: 'near',
      options: [
        { value: 'near', label: '最近到期' },
        { value: 'next', label: '第二个到期日' },
      ],
    },
    {
      key: 'color',
      label: '线条颜色',
      type: 'color',
      default: '#8b5cf6',
    },
    {
      key: 'lineWidth',
      label: '线宽',
      type: 'number',
      default: 2,
      min: 1,
      max: 4,
      integer: true,
    },
    {
      key: 'lineStyle',
      label: '线型',
      type: 'select',
      default: 'solid',
      options: [
        { value: 'solid', label: '实线' },
        { value: 'dashed', label: '虚线' },
        { value: 'dotted', label: '点线' },
      ],
    },
    {
      key: 'showFill',
      label: '背景渐变填充',
      type: 'boolean',
      default: true,
    },
  ],
  render(bars, parameters, context) {
    const color = String(parameters.color || '#8b5cf6');
    const style = String(parameters.lineStyle || 'solid');
    const lineStyle =
      style === 'dashed' || style === 'dotted' ? style : 'solid';
    const values = bars.map((bar) => context?.atmIv?.get(bar.time)?.iv);
    return [
      {
        id: 'atm-iv',
        type: parameters.showFill === false ? 'line' : 'area',
        title: '平值隐波',
        color,
        topColor: color + '26',
        bottomColor: color + '04',
        lineWidth: Number(parameters.lineWidth || 2) as 1 | 2 | 3 | 4,
        lineStyle,
        percentAxis: 'left',
        percentAxisPrecision: 2,
        background: true,
        data: points(bars, values),
      },
    ];
  },
};
