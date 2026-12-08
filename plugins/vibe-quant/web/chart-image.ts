import {
  CandlestickSeries,
  createChart,
  type UTCTimestamp,
} from 'lightweight-charts';
import type { ChartImageData } from '../chart-image';
import { durationLabel } from '../shared';
import { barLabelTime } from './chart-time';
import { pricePrecision, readoutTime } from './readout-format';
import { defaultParameters } from './indicators/preferences';
import { INDICATORS } from './indicators/registry';
import { IndicatorRenderer } from './indicators/renderer';

export async function render(data: ChartImageData) {
  const { bars, duration, firstVisible } = data;
  const first = bars[firstVisible],
    last = bars.at(-1)!;
  const selected = INDICATORS.filter((indicator) =>
    data.indicators.includes(indicator.id),
  );
  const subPanes = selected.reduce(
    (n, d) => n + Number(d.type === 'sub') + Number(!!d.companionPane),
    0,
  );
  document.body.style.cssText =
    'margin:0;background:white;color:#172821;font:15px system-ui,sans-serif';
  const main = document.body.appendChild(document.createElement('main'));
  main.style.padding = '24px 28px 16px';
  const heading = main.appendChild(document.createElement('h1'));
  heading.style.cssText = 'margin:0 0 6px;font-size:24px';
  heading.textContent = [data.symbol, data.name, durationLabel(duration)]
    .filter(Boolean)
    .join(' · ');
  const subtitle = main.appendChild(document.createElement('div'));
  subtitle.style.cssText = 'color:#526459;margin-bottom:14px';
  subtitle.textContent = `${readoutTime(first.time)} — ${readoutTime(last.time)}（北京时间 · K 线起始） · ${bars.length - firstVisible} 根 · ${data.engine}`;
  if (selected.length) {
    const legend = main.appendChild(document.createElement('div'));
    legend.style.marginBottom = '10px';
    legend.textContent = selected.map((d) => d.name).join('  /  ');
  }
  const container = main.appendChild(document.createElement('div'));
  const tick = data.priceTick && data.priceTick > 0 ? data.priceTick : 0.01;
  const priceFormat = {
    type: 'price',
    precision: pricePrecision(tick),
    minMove: tick,
  } as const;
  const chart = createChart(container, {
    width: container.clientWidth,
    height: 390 + subPanes * 145,
    layout: { attributionLogo: true, textColor: '#405449' },
    grid: { vertLines: { visible: false }, horzLines: { color: '#e6ece8' } },
    timeScale: {
      borderVisible: false,
      timeVisible: duration < 86400,
      secondsVisible: false,
      minBarSpacing: 0.25,
      fixRightEdge: true,
      maxBarSpacing: container.clientWidth,
      tickMarkFormatter: (time: number) =>
        readoutTime(time).slice(
          duration < 86400 ? 5 : 0,
          duration < 86400 ? 16 : 10,
        ),
    },
    rightPriceScale: { borderVisible: false },
    localization: { locale: 'zh-CN' },
  });
  chart.panes()[0].setStretchFactor(3);
  const prices = chart.addSeries(CandlestickSeries, {
    upColor: '#cc3e4d',
    downColor: '#248659',
    wickUpColor: '#cc3e4d',
    wickDownColor: '#248659',
    borderVisible: false,
    priceFormat,
  });
  prices.setData(
    bars.map((b) => ({
      ...b,
      time: barLabelTime(b.time, duration) as UTCTimestamp,
    })),
  );
  const warnings = [...data.warnings];
  const indicators = new IndicatorRenderer(
    chart,
    priceFormat,
    duration,
    prices,
    (items) => warnings.push(...items),
    (panels) => {
      for (const panel of panels) {
        const summary = main.appendChild(document.createElement('p'));
        summary.textContent = [
          panel.title,
          ...panel.rows.map((r) => `${r.label} ${r.value}`),
          panel.note,
        ]
          .filter(Boolean)
          .join(' · ');
      }
    },
  );
  indicators.update(
    bars,
    Object.fromEntries(
      selected.map((d) => [
        d.id,
        { visible: true, parameters: defaultParameters(d) },
      ]),
    ),
    {
      volumeProfile: data.volumeProfile,
      footprint: data.footprint,
      gex: data.gex,
      atmIv: new Map(data.atmIv?.map((row) => [row.time, row])),
      basis: new Map(data.basis?.map((row) => [row.time, row])),
    },
  );
  chart.timeScale().setVisibleLogicalRange({
    from: firstVisible,
    to: bars.length - 1,
  });
  if (warnings.length) {
    const notes = main.appendChild(document.createElement('div'));
    notes.style.cssText = 'margin-top:8px;color:#805e1b;font-size:13px';
    notes.textContent = warnings.join(' ');
  }
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  return warnings;
}
