import type { BasisMinute, BasisSignal } from '../../../rolling-basis';
import type {
  IndicatorDefinition,
  IndicatorPlot,
  IndicatorPoint,
  IndicatorDrawing,
} from '../types';

function linePoints(
  rows: (BasisMinute | undefined)[],
  field: 'rate' | 'mean',
): IndicatorPoint[] {
  const points: IndicatorPoint[] = [];
  let last: BasisMinute | undefined;
  for (const row of rows) {
    if (!row || row.provisional || row[field] === undefined) continue;
    if (
      last &&
      (last.contract !== row.contract || row.time - last.time !== 60)
    ) {
      // Lightweight Charts connects across whitespace. The outgoing segment owns its color.
      points[points.length - 1].color = 'transparent';
    }
    points.push({ time: row.time, value: row[field] });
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
  priceFormat: 'percent',
  precision: 3,
  companionPane: {
    id: 'rollingBasisMomentum',
    type: 'sub',
    contextKey: 'basis',
    priceFormat: 'bp',
    precision: 1,
    paneWeight: 0.8,
    render(bars, _parameters, context) {
      return [
        {
          id: 'momentum',
          type: 'histogram',
          title: '',
          color: '#cc3e4d',
          referenceLines: [{ value: 0, color: '#87948b80' }],
          data: bars.map(({ time }) => {
            const point = context?.basis?.get(time);
            if (point?.changeBp === undefined) return { time };
            const value = -point.changeBp || 0;
            const color = value >= 0 ? '#cc3e4d' : '#248659';
            return {
              time,
              value,
              color: point.provisional ? color + '66' : color,
            };
          }),
        },
      ];
    },
  },
  description:
    '按同一分钟的（现货 − 期货）÷ 现货计算，正值贴水，负值升水。蓝色细线为当前值，橙色粗线为窗口均值。下方红柱向上表示期货相对走强，绿柱向下表示走弱，柱高为窗口内的变化（bp）。虚线与浅色柱为盘中暂估。缺失分钟、休市或换月后重新累计。',
  parameters: [
    {
      key: 'minutes',
      label: '滚动窗口（分钟）',
      type: 'number',
      integer: true,
      min: 1,
      max: 240,
      default: 15,
    },
    {
      key: 'annotation',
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
  render(bars, _parameters, context) {
    const rows = bars.map((b) => context?.basis?.get(b.time));
    const current = rows.at(-1);
    const before = rows.at(-2);
    const plots: IndicatorPlot[] = [];
    for (const field of ['rate', 'mean'] as const) {
      const color = field === 'rate' ? '#4e92ce' : '#cb883b';
      const lineWidth = field === 'rate' ? 1 : 2;
      plots.push({
        id: field,
        type: 'line',
        title: '',
        color,
        lineWidth,
        data: linePoints(rows, field),
        zeroLine: field === 'rate',
      });
      if (current?.provisional && current[field] !== undefined) {
        const data =
          before &&
          before[field] !== undefined &&
          before.contract === current.contract &&
          current.time - before.time === 60
            ? [{ time: before.time, value: before[field] }]
            : [];
        data.push({ time: current.time, value: current[field] });
        plots.push({
          id: field + '-live',
          type: 'line',
          title: '',
          color,
          lineWidth,
          dashed: true,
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
      if (
        !row ||
        row.provisional ||
        !prior ||
        row.time - prior.time !== 60 ||
        row.contract !== prior.contract
      )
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
              ? { text: row.signal, size: 'small', avoidOverlap: true }
              : {}),
          });
        }
      }
      prior = row;
    }
    return { drawings };
  },
};
