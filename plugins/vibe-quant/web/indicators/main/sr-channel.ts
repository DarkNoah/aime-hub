// Adapted from the user-supplied Pine Script, © LonesomeTheBlue, MPL-2.0.
// https://mozilla.org/MPL/2.0/
import { movingAverage, points } from '../calculations.js';
import type { IndicatorDefinition, IndicatorPlot } from '../types.js';
import { calculateSrChannels } from './sr-channel/engine.js';
import { srChannelParameters, srChannelSettings } from './sr-channel/settings.js';

export const srChannelIndicator: IndicatorDefinition = {
  id: 'srChannel',
  type: 'main',
  name: '支撑阻力通道',
  description:
    '按 LonesomeTheBlue 原脚本，用拐点聚集、通道宽度和触碰强度筛选支撑 / 阻力区间，通道向左右延伸。可选两条 SMA / EMA 与拐点、突破标记；末根 K 线参与计算，盘中通道可能随行情变化。',
  source: {
    name: 'LonesomeTheBlue · MPL-2.0',
    url: 'https://mozilla.org/MPL/2.0/',
  },
  defaultVisible: false,
  requiresCandles: true,
  priceFormat: 'price',
  parameters: srChannelParameters,
  render(bars, parameters) {
    const settings = srChannelSettings(parameters);
    const plots: IndicatorPlot[] = [];
    const closes = bars.map((bar) => bar.close);
    if (settings.ma1Enabled)
      plots.push({
        id: 'ma1',
        type: 'line',
        title: `MA1 ${settings.ma1Type.toUpperCase()} ${settings.ma1Length}`,
        color: '#2196f3',
        lineWidth: 1,
        data: points(
          bars,
          movingAverage(closes, settings.ma1Length, settings.ma1Type),
        ),
      });
    if (settings.ma2Enabled)
      plots.push({
        id: 'ma2',
        type: 'line',
        title: `MA2 ${settings.ma2Type.toUpperCase()} ${settings.ma2Length}`,
        color: '#f23645',
        lineWidth: 1,
        data: points(
          bars,
          movingAverage(closes, settings.ma2Length, settings.ma2Type),
        ),
      });
    return plots;
  },
  renderOverlay: (bars, parameters) =>
    calculateSrChannels(bars, srChannelSettings(parameters)),
};
