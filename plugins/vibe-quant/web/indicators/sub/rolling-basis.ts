import { basisLines, basisLineParameters } from './rolling-basis/settings.js';
import type { BasisMinute, BasisSignal } from '../../../rolling-basis.js';
import type {
  IndicatorDefinition,
  IndicatorPlot,
  IndicatorPoint,
  IndicatorDrawing,
} from '../types.js';

function linePoints(
  rows: (BasisMinute | undefined)[],
  period: number,
): IndicatorPoint[] {
  const points: IndicatorPoint[] = [];
  let last: BasisMinute | undefined;
  for (const row of rows) {
    const value = row?.means?.[period];
    if (!row || row.provisional || value === undefined) continue;
    if (last && row.previousTime !== last.time) {
      // Lightweight Charts connects across whitespace. The outgoing segment owns its color.
      points[points.length - 1].color = 'transparent';
    }
    points.push({ time: row.time, value });
    last = row;
  }
  return points;
}

const marks = {
  上涨得到期货确认: ['below', 'triangle'],
  下跌得到期货确认: ['above', 'triangle'],
  关注止跌反弹: ['below', 'outline'],
  警惕上涨乏力: ['above', 'outline'],
  关注向上突破: ['below', 'chevron'],
  关注向下突破: ['above', 'chevron'],
} as const satisfies Record<
  BasisSignal,
  readonly [IndicatorDrawing['align'], IndicatorDrawing['markerShape']]
>;

export const rollingBasisIndicator: IndicatorDefinition = {
  id: 'rollingBasis',
  type: 'sub',
  name: '滚动升贴水率',
  defaultVisible: false,
  contextKey: 'basis',
  priceFormat: 'bp',
  precision: 1,
  description:
    '左轴为三档升贴水率均线（%），正值贴水。右轴红柱向上表示期货相对走强，绿柱向下表示走弱（bp）。窗口跳过日内例行休市，缺数或换月后重新累计。浅色表示盘中暂估。',
  parameters: [
    {
      key: 'minutes',
      label: '动量窗口（交易分钟）',
      type: 'number',
      integer: true,
      min: 1,
      max: 240,
      default: 15,
    },
    ...basisLineParameters,
    {
      key: 'annotation',
      group: '主图标注',
      label: '潜在含义标注（主图）',
      type: 'select',
      default: 'off',
      options: [
        { value: 'off', label: '关闭' },
        { value: 'icon', label: '图标' },
        { value: 'text', label: '文字' },
      ],
      description:
        '连续两根收盘确认后标记。向上表示期货相对走强，向下表示走弱。实心三角表示趋势确认，空心三角表示期现背离，折角表示横盘中的突破观察。',
    },
  ],
  render(bars, parameters, context) {
    const rows = bars.map((b) => context?.basis?.get(b.time));
    const current = rows.at(-1);
    const before = rows.at(-2);
    const plots: IndicatorPlot[] = [
      {
        id: 'momentum',
        type: 'histogram',
        title: '',
        color: '#cc3e4d',
        referenceLines: [{ value: 0, color: '#87948b80' }],
        data: bars.map(({ time }, i) => {
          const row = rows[i];
          if (row?.changeBp === undefined) return { time };
          const value = -row.changeBp || 0;
          const color = value >= 0 ? '#cc3e4d' : '#248659';
          return { time, value, color: row.provisional ? color + '66' : color };
        }),
      },
    ];
    for (const line of basisLines(parameters)) {
      const plot: IndicatorPlot = {
        id: line.id,
        type: 'line',
        title: '',
        color: line.color,
        percentAxis: 'left',
        lineStyle: line.style,
        lineWidth: 2,
        data: linePoints(rows, line.period),
      };
      plots.push(plot);
      const estimate = current?.means?.[line.period];
      if (current?.provisional && estimate !== undefined) {
        const prior = before?.means?.[line.period];
        const data: IndicatorPoint[] = [];
        if (
          before &&
          current.previousTime === before.time &&
          prior !== undefined
        )
          data.push({ time: before.time, value: prior });
        data.push({ time: current.time, value: estimate });
        plots.push({
          ...plot,
          id: line.id + '-live',
          color: line.color + '99',
          lineStyle: 'dashed',
          data,
        });
      }
    }
    return plots;
  },
  renderOverlay(bars, parameters, _duration, context) {
    const drawings: IndicatorDrawing[] = [];
    const style = parameters.annotation;
    if (style !== 'icon' && style !== 'text') return { drawings };
    let confirmed: string | undefined, prior: BasisMinute | undefined;
    for (const [i, bar] of bars.entries()) {
      const row = context?.basis?.get(bar.time);
      if (!row || row.provisional || !prior || row.previousTime !== prior.time)
        confirmed = undefined;
      else if (row.signal === prior.signal && confirmed !== row.signal) {
        confirmed = row.signal;
        if (row.signal) {
          const [align, markerShape] = marks[row.signal];
          const price = align === 'below' ? bar.low : bar.high;
          drawings.push({
            id: 'basis-' + bar.time,
            kind: style === 'text' ? 'label' : 'marker',
            from: i,
            to: i,
            top: price,
            bottom: price,
            color: align === 'below' ? '#cc3e4d' : '#248659',
            align,
            markerShape,
            ...(style === 'text'
              ? {
                  text: row.signal,
                  size: 'small',
                  avoidOverlap: true,
                  candleArrow: true,
                }
              : {}),
          });
        }
      }
      prior = row;
    }
    return { drawings };
  },
};
