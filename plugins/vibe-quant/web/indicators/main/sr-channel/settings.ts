// Adapted from “Support Resistance Channels”, © LonesomeTheBlue, MPL-2.0.
// https://mozilla.org/MPL/2.0/
import type { IndicatorParameter, IndicatorParameters } from '../../types.js';

export const srChannelParameters = [
  {
    key: 'pivotPeriod',
    label: '拐点周期',
    type: 'number',
    default: 10,
    min: 4,
    max: 30,
    integer: true,
    group: '基础设置',
    description: '计算拐点时左右各检查的 K 线数量。',
  },
  {
    key: 'pivotSource',
    label: '拐点来源',
    type: 'select',
    default: 'hl',
    options: [
      { value: 'hl', label: '最高 / 最低价' },
      { value: 'co', label: '收盘 / 开盘价' },
    ],
    group: '基础设置',
  },
  {
    key: 'channelWidth',
    label: '最大通道宽度 %',
    type: 'number',
    default: 5,
    min: 1,
    max: 8,
    integer: true,
    group: '基础设置',
    description:
      '按最近 300 根 K 线的最高 / 最低价范围计算允许的通道高度；不足 300 根时暂不生成通道。',
  },
  {
    key: 'minStrength',
    label: '最小强度',
    type: 'number',
    default: 1,
    min: 1,
    integer: true,
    group: '基础设置',
    description: '通道至少需要包含的拐点数量。',
  },
  {
    key: 'maxChannels',
    label: '最多通道数量',
    type: 'number',
    default: 6,
    min: 1,
    max: 10,
    integer: true,
    group: '基础设置',
  },
  {
    key: 'loopback',
    label: '回溯周期',
    type: 'number',
    default: 290,
    min: 100,
    max: 400,
    integer: true,
    group: '基础设置',
    description: '保留拐点并计算通道强度的 K 线回溯范围。',
  },
  {
    key: 'ma1Enabled',
    label: '均线 1',
    type: 'boolean',
    default: false,
    group: '均线',
  },
  {
    key: 'ma1Length',
    label: '均线 1 周期',
    type: 'number',
    default: 50,
    min: 1,
    integer: true,
    group: '均线',
  },
  {
    key: 'ma1Type',
    label: '均线 1 类型',
    type: 'select',
    default: 'sma',
    options: [
      { value: 'sma', label: 'SMA 简单移动平均' },
      { value: 'ema', label: 'EMA 指数移动平均' },
    ],
    group: '均线',
  },
  {
    key: 'ma2Enabled',
    label: '均线 2',
    type: 'boolean',
    default: false,
    group: '均线',
  },
  {
    key: 'ma2Length',
    label: '均线 2 周期',
    type: 'number',
    default: 200,
    min: 1,
    integer: true,
    group: '均线',
  },
  {
    key: 'ma2Type',
    label: '均线 2 类型',
    type: 'select',
    default: 'sma',
    options: [
      { value: 'sma', label: 'SMA 简单移动平均' },
      { value: 'ema', label: 'EMA 指数移动平均' },
    ],
    group: '均线',
  },
  {
    key: 'showPivots',
    label: '显示拐点',
    type: 'boolean',
    default: false,
    group: '显示',
  },
  {
    key: 'showBroken',
    label: '显示突破的支撑 / 阻力',
    type: 'boolean',
    default: false,
    group: '显示',
  },
  {
    key: 'resistanceColor',
    label: '阻力颜色',
    type: 'color',
    default: '#f2364540',
    alpha: true,
    group: '颜色',
  },
  {
    key: 'supportColor',
    label: '支撑颜色',
    type: 'color',
    default: '#00e67640',
    alpha: true,
    group: '颜色',
  },
  {
    key: 'inChannelColor',
    label: '价格在通道内颜色',
    type: 'color',
    default: '#787b8640',
    alpha: true,
    group: '颜色',
  },
] as const satisfies readonly IndicatorParameter[];

export interface SrChannelSettings {
  pivotPeriod: number;
  pivotSource: string;
  channelWidth: number;
  minStrength: number;
  maxChannels: number;
  loopback: number;
  ma1Enabled: boolean;
  ma1Length: number;
  ma1Type: string;
  ma2Enabled: boolean;
  ma2Length: number;
  ma2Type: string;
  showPivots: boolean;
  showBroken: boolean;
  resistanceColor: string;
  supportColor: string;
  inChannelColor: string;
}

export function srChannelSettings(
  parameters: IndicatorParameters,
): SrChannelSettings {
  return Object.fromEntries(
    srChannelParameters.map((field) => [
      field.key,
      parameters[field.key] ?? field.default,
    ]),
  ) as unknown as SrChannelSettings;
}
