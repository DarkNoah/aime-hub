import { defaultBasisWindows } from '../../../../rolling-basis.js';
import type { IndicatorParameter, IndicatorParameters } from '../../types.js';

const slots = [
  { key: 'fast', label: '短线', color: '#eda629', style: 'solid' },
  { key: 'medium', label: '中线', color: '#4387eb', style: 'solid' },
  { key: 'slow', label: '长线', color: '#a77ae5', style: 'dashed' },
] as const;

export const basisLineParameters = slots.flatMap(
  (slot, index): IndicatorParameter[] => [
    {
      key: slot.key + 'Minutes',
      label: slot.label + '周期（交易分钟）',
      group: slot.label,
      type: 'number',
      min: 1,
      max: 240,
      integer: true,
      default: defaultBasisWindows[index],
    },
    {
      key: slot.key + 'Color',
      label: slot.label + '颜色',
      group: slot.label,
      type: 'color',
      default: slot.color,
    },
    {
      key: slot.key + 'Style',
      label: slot.label + '线型',
      group: slot.label,
      type: 'select',
      default: slot.style,
      options: [
        { value: 'solid', label: '实线' },
        { value: 'dashed', label: '虚线' },
        { value: 'dotted', label: '点线' },
      ],
    },
  ],
);

export function basisLines(parameters: IndicatorParameters = {}) {
  return slots.map((slot, index) => {
    const style = parameters[slot.key + 'Style'] ?? slot.style;
    return {
      id: slot.key,
      period: Number(
        parameters[slot.key + 'Minutes'] ?? defaultBasisWindows[index],
      ),
      color: String(parameters[slot.key + 'Color'] ?? slot.color),
      style: style === 'dotted' || style === 'dashed' ? style : 'solid',
    } as const;
  });
}
