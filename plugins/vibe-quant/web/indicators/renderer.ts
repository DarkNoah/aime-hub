import {
  AreaSeries,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type AutoscaleInfoProvider,
  type IChartApi,
  type IPaneApi,
  type IPriceLine,
  type ISeriesApi,
  type PriceFormat,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import type { Bar } from '../../shared';
import { barLabelTime } from '../chart-time';
import { INDICATORS } from './registry';
import { IndicatorDrawingPrimitive } from './drawing-primitive';
import { IndicatorPlotPrimitive } from './plot-primitive';
import type {
  IndicatorContext,
  IndicatorDashboard,
  IndicatorOverlay,
  IndicatorPlot,
  IndicatorPreference,
  IndicatorPreferences,
} from './types';

type PlotSeries = (
  | { type: 'line'; api: ISeriesApi<'Line'>; zeroLine?: IPriceLine }
  | { type: 'area'; api: ISeriesApi<'Area'> }
  | { type: 'histogram'; api: ISeriesApi<'Histogram'> }
) & {
  primitive?: IndicatorPlotPrimitive;
  referenceLines?: Map<number, IPriceLine>;
};

const includeZero: AutoscaleInfoProvider = (base) => {
  const info = base();
  if (!info?.priceRange) return info;
  return {
    ...info,
    priceRange: {
      minValue: Math.min(0, info.priceRange.minValue),
      maxValue: Math.max(0, info.priceRange.maxValue),
    },
  };
};

const symmetricRange: AutoscaleInfoProvider = (base) => {
  const info = base();
  if (!info?.priceRange) return info;
  const extent = Math.max(
    0.1,
    Math.abs(info.priceRange.minValue),
    Math.abs(info.priceRange.maxValue),
  );
  return { ...info, priceRange: { minValue: -extent, maxValue: extent } };
};

interface Instance {
  pane: IPaneApi<Time>;
  plots: Map<string, PlotSeries>;
  preference?: IndicatorPreference;
  primitive?: IndicatorDrawingPrimitive;
  overlay?: IndicatorOverlay;
  context?: IndicatorContext;
  usesLeftScale?: boolean;
}

/** Reconcile series in place so visibility/settings never recreate the price chart. */
export class IndicatorRenderer {
  private leftScaleVisible = false;
  private instances = new Map<string, Instance>();
  private previousBars: readonly Bar[] | undefined;
  private coloredCandles = false;
  private warningKey = '';
  private dashboardKey = '';

  constructor(
    private chart: IChartApi,
    private priceFormat: PriceFormat,
    private duration: number,
    private prices: ISeriesApi<'Candlestick'> | ISeriesApi<'Line'>,
    private onWarnings?: (warnings: string[]) => void,
    private onDashboards?: (dashboards: IndicatorDashboard[]) => void,
  ) {}

  update(
    bars: readonly Bar[],
    preferences: IndicatorPreferences,
    context?: IndicatorContext,
  ) {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const definitions = INDICATORS.filter(
      (definition) =>
        preferences[definition.id]?.visible &&
        (!definition.requiresCandles ||
          this.prices.seriesType() === 'Candlestick'),
    ).flatMap((definition) =>
      (definition.companionPane
        ? [definition, definition.companionPane]
        : [definition]
      ).map((pane) => ({
        definition: pane,
        preference: preferences[definition.id],
      })),
    );
    for (const [id, instance] of this.instances) {
      if (definitions.some(({ definition }) => definition.id === id)) continue;
      if (instance.primitive) this.prices.detachPrimitive(instance.primitive);
      for (const plot of instance.plots.values()) this.removePlot(plot);
      this.instances.delete(id);
    }
    let subIndex = 1;
    for (const { definition, preference } of definitions) {
      if (!preference?.visible) continue;
      let instance = this.instances.get(definition.id);
      if (!instance) {
        const pane =
          definition.type === 'main'
            ? this.chart.panes()[0]
            : this.chart.addPane();
        if (definition.type === 'sub')
          pane.setStretchFactor(definition.paneWeight ?? 1);
        instance = { pane, plots: new Map() };
        this.instances.set(definition.id, instance);
      }
      if (definition.type === 'sub') {
        if (instance.pane.paneIndex() !== subIndex)
          instance.pane.moveTo(subIndex);
        subIndex += 1;
      }
      if (
        this.previousBars === bars &&
        instance.preference === preference &&
        (!definition.contextKey ||
          instance.context?.[definition.contextKey] ===
            context?.[definition.contextKey])
      )
        continue;
      const plots = definition.render(bars, preference.parameters, context);
      instance.usesLeftScale = plots.some(
        (plot) => plot.percentAxis === 'left',
      );
      if (definition.renderOverlay) {
        instance.overlay = definition.renderOverlay(
          bars,
          preference.parameters,
          this.duration,
          {
            ...context,
            pricePrecision:
              this.priceFormat.type === 'price'
                ? this.priceFormat.precision
                : undefined,
          },
        );
        if (!instance.primitive) {
          instance.primitive = new IndicatorDrawingPrimitive();
          this.prices.attachPrimitive(instance.primitive);
        }
        instance.primitive.setDrawings(
          instance.overlay.drawings,
          instance.overlay.footprint,
          instance.overlay.gexProfile,
        );
      }
      const precision = definition.precision ?? 4;
      const minMove = 10 ** -precision;
      let format: PriceFormat = { type: 'price', precision, minMove };
      if (definition.priceFormat === 'volume')
        format = { type: 'volume', precision: 0, minMove: 1 };
      else if (
        definition.priceFormat === 'percent' ||
        definition.priceFormat === 'bp'
      )
        format = {
          type: 'custom',
          minMove,
          formatter: (value) =>
            value.toFixed(precision) +
            (definition.priceFormat === 'bp' ? ' bp' : '%'),
        };
      else if (
        definition.type === 'main' &&
        definition.priceFormat !== 'oscillator'
      )
        format = this.priceFormat;
      // Keep the pane while reconciling a script whose set of plots changes.
      instance.pane.setPreserveEmptyPane(true);
      for (const [id, series] of instance.plots) {
        if (plots.some((plot) => plot.id === id && plot.type === series.type))
          continue;
        this.removePlot(series);
        instance.plots.delete(id);
      }
      for (const plot of plots) {
        let series = instance.plots.get(plot.id);
        if (!series) {
          const axisPrecision = plot.percentAxisPrecision ?? 3;
          const axisOptions = plot.percentAxis
            ? {
                priceScaleId: plot.percentAxis,
                priceFormat: {
                  type: 'custom' as const,
                  minMove: 10 ** -axisPrecision,
                  formatter: (value: number) =>
                    value.toFixed(axisPrecision) + '%',
                },
              }
            : {};
          series =
            plot.type === 'line'
              ? {
                  type: 'line',
                  api: instance.pane.addSeries(LineSeries, {
                    priceFormat: format,
                    ...axisOptions,
                    ...(definition.priceFormat === 'percent' && plot.zeroLine
                      ? { autoscaleInfoProvider: includeZero }
                      : {}),
                  }),
                }
              : plot.type === 'area'
                ? {
                    type: 'area',
                    api: instance.pane.addSeries(AreaSeries, {
                      priceFormat: format,
                      ...axisOptions,
                    }),
                  }
                : {
                    type: 'histogram',
                    api: instance.pane.addSeries(HistogramSeries, {
                      priceFormat: format,
                      ...(definition.priceFormat === 'bp'
                        ? { autoscaleInfoProvider: symmetricRange }
                        : {}),
                    }),
                  };
          instance.plots.set(plot.id, series);
        }
        this.updatePlot(series, plot);
      }
      instance.pane.setPreserveEmptyPane(false);
      instance.preference = preference;
      instance.context = context;
    }
    const instances = [...this.instances.values()];
    const showLeft = instances.some((instance) => instance.usesLeftScale);
    if (this.leftScaleVisible !== showLeft) {
      this.chart.applyOptions({
        leftPriceScale: { visible: showLeft, borderVisible: false },
      });
      this.leftScaleVisible = showLeft;
    }
    const warnings = instances.flatMap(
      (instance) => instance.overlay?.warnings ?? [],
    );
    const warningKey = JSON.stringify(warnings);
    if (this.warningKey !== warningKey) {
      this.warningKey = warningKey;
      this.onWarnings?.(warnings);
    }
    const dashboards = instances.flatMap(
      (instance) => instance.overlay?.dashboards ?? [],
    );
    const dashboardKey = JSON.stringify(dashboards);
    if (this.dashboardKey !== dashboardKey) {
      this.dashboardKey = dashboardKey;
      this.onDashboards?.(dashboards);
    }
    const colors = instances.map((instance) => instance.overlay?.candleColors);
    const hasColors = colors.some((values) =>
      values?.some((value) => value !== undefined),
    );
    // Replacing data also clears stale per-candle overrides when a layer is hidden.
    if (
      this.prices.seriesType() === 'Candlestick' &&
      (hasColors || this.coloredCandles)
    ) {
      (this.prices as ISeriesApi<'Candlestick'>).setData(
        bars.map((bar, index) => {
          const color = colors
            .map((values) => values?.[index])
            .findLast((value) => value !== undefined);
          return {
            time: barLabelTime(bar.time, this.duration) as UTCTimestamp,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
            ...(color ? { color, borderColor: color, wickColor: color } : {}),
          };
        }),
      );
    }
    this.coloredCandles = hasColors;
    this.previousBars = bars;
    if (range) this.chart.timeScale().setVisibleLogicalRange(range);
  }

  private updatePlot(series: PlotSeries, plot: IndicatorPlot) {
    const lineStyle =
      plot.lineStyle === 'dotted'
        ? LineStyle.Dotted
        : plot.lineStyle === 'dashed' || plot.dashed
          ? LineStyle.Dashed
          : LineStyle.Solid;
    if (series.type === 'area') {
      series.api.applyOptions({
        title: plot.title,
        lineColor: plot.color,
        topColor: plot.topColor ?? plot.color + '28',
        bottomColor: plot.bottomColor ?? plot.color + '04',
        lineWidth: plot.lineWidth ?? 2,
        lineStyle,
        priceLineVisible: false,
        lastValueVisible: true,
      });
    } else {
      series.api.applyOptions({
        title: plot.title,
        color: plot.color,
        priceLineVisible: false,
        lastValueVisible: true,
      });
    }
    if (series.type === 'line') {
      series.api.applyOptions({
        lineWidth: plot.lineWidth ?? 2,
        lineStyle,
      });
      if (plot.zeroLine && !series.zeroLine) {
        series.zeroLine = series.api.createPriceLine({
          price: 0,
          color: '#87948b',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: false,
        });
      } else if (!plot.zeroLine && series.zeroLine) {
        series.api.removePriceLine(series.zeroLine);
        series.zeroLine = undefined;
      }
    }
    if (plot.background) series.api.setSeriesOrder?.(0);
    series.api.setData(
      plot.data.map((point) => ({
        ...point,
        time: barLabelTime(point.time, this.duration) as UTCTimestamp,
      })),
    );
    const referenceLines = (series.referenceLines ??= new Map());
    for (const [value, line] of referenceLines) {
      if (plot.referenceLines?.some((reference) => reference.value === value))
        continue;
      series.api.removePriceLine(line);
      referenceLines.delete(value);
    }
    for (const reference of plot.referenceLines ?? []) {
      const options = {
        price: reference.value,
        color: reference.color,
        lineWidth: 1 as const,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
      };
      const line = referenceLines.get(reference.value);
      if (line) line.applyOptions(options);
      else
        referenceLines.set(
          reference.value,
          series.api.createPriceLine(options),
        );
    }
    if (plot.overlay) {
      if (!series.primitive) {
        series.primitive = new IndicatorPlotPrimitive();
        series.api.attachPrimitive(series.primitive);
      }
      series.primitive.setOverlay(plot.overlay);
    } else if (series.primitive) {
      series.api.detachPrimitive(series.primitive);
      series.primitive = undefined;
    }
  }

  private removePlot(series: PlotSeries) {
    if (series.primitive) series.api.detachPrimitive(series.primitive);
    this.chart.removeSeries(series.api);
  }

  setHoveredGexStrike(strike: number | null) {
    this.instances.get('gex')?.primitive?.setHoveredGexStrike(strike);
  }

  dispose() {
    for (const instance of this.instances.values()) {
      if (instance.primitive) this.prices.detachPrimitive(instance.primitive);
      for (const series of instance.plots.values()) this.removePlot(series);
    }
    this.instances.clear();
    this.previousBars = undefined;
  }
}
