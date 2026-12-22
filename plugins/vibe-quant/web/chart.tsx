import type { MarketStrategyHint } from '../signal-types';
import {
  strategyHintMarkers,
  strategyHintDrawings,
} from './signals/chart-overlays';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useFootprint } from './indicators/main/footprint/use-footprint';
import { basisLines } from './indicators/sub/rolling-basis/settings';
import { BasisReadout } from './indicators/sub/rolling-basis/readout';
import { useGex, type GexSource } from './indicators/main/gex/use-gex';
import { useAtmIv } from './indicators/main/atm-iv/use-atm-iv';
import { replayBarEnd } from '../replay-types';
import {
  useRollingBasis,
  type BasisSource,
} from './indicators/sub/rolling-basis/use-rolling-basis';
import {
  CandlestickSeries,
  ColorType,
  LineSeries,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type ISeriesApi,
  type IPriceLine,
  type PriceFormat,
  type LogicalRange,
  type MouseEventParams,
  type UTCTimestamp,
} from 'lightweight-charts';
import { MONTH_DURATION, isNearIndex, type Bar } from '../shared';
import { IndicatorRenderer } from './indicators/renderer';
import type {
  IndicatorDashboard,
  IndicatorPreferences,
} from './indicators/types';
import { IndicatorDashboards } from './indicators/indicator-dashboards';
import {
  centeredRange,
  paneLeft,
  type PageDirection,
} from './chart-navigation';
import { flashJumpMarker } from './chart-jump-marker';
import { DrawingController } from './drawings/controller';
import { DrawingHint, DrawingToolbar } from './drawings/toolbar';
import { DrawingSelectionToolbar } from './drawings/selection-toolbar';
import { NoteEditor } from './drawings/note-editor';
import { EMPTY_DRAWING_STATE, type Drawing } from './drawings/model';
import { ChartReadout, type ChartReadoutHandle } from './chart-readout';
import { pricePrecision, readoutTime } from './readout-format';
import { barLabelTime, barStartTime } from './chart-time';
import {
  paperTradeMarkers,
  tradeMarkers,
  type PaperChartFills,
} from './trade-markers';
import type {
  RiskLevelRecord,
  TradeRecord,
  TradeReplay,
} from '../strategy-types';
import { TradeRiskPrimitive } from './trade-risk-primitive';
import { tradeRiskDrawings } from './trade-risk';
import { exitMarkerLabel } from './trade-exit';
import {
  useVolumeProfile,
  type VolumeProfileSource,
} from './indicators/main/volume-profile/use-volume-profile';

export function MarketChart({
  symbol,
  bars,
  identity,
  duration,
  intraday = false,
  priceTick,
  indicators,
  targetTime = null,
  historical = false,
  onLoadMore,
  drawingScope = identity,
  drawingSharedScope = drawingScope,
  trade,
  markerTimes,
  riskLevels,
  strategyHints,
  paperFills,
  hiddenStrategyIds,
  showDrawingTools = true,
  footprintPluginId,
  volumeProfileSource,
  basisSource,
  gexSource,
  replay = false,
  onSelectReplayTime,
  className = 'min-h-[440px] lg:min-h-[560px]',
}: {
  symbol: string;
  bars: Bar[];
  identity: string;
  duration: number;
  intraday?: boolean;
  priceTick: number;
  indicators: IndicatorPreferences;
  targetTime?: number | null;
  historical?: boolean;
  onLoadMore?: (direction: PageDirection) => void;
  drawingScope?: string;
  drawingSharedScope?: string;
  trade?: TradeRecord;
  markerTimes?: TradeReplay['markerTimes'];
  riskLevels?: readonly RiskLevelRecord[];
  strategyHints?: readonly MarketStrategyHint[];
  paperFills?: PaperChartFills;
  hiddenStrategyIds?: ReadonlySet<string>;
  showDrawingTools?: boolean;
  footprintPluginId?: string;
  volumeProfileSource?: VolumeProfileSource;
  basisSource?: BasisSource;
  gexSource?: GexSource;
  replay?: boolean;
  onSelectReplayTime?: (time: number) => void;
  className?: string;
}) {
  const hasStrategyHints = strategyHints !== undefined;
  const basisEnabled =
    !!basisSource && duration === 60 && !!indicators.rollingBasis?.visible;
  const minutes = Number(indicators.rollingBasis?.parameters.minutes ?? 15);
  const basis = useRollingBasis(
    basisEnabled ? basisSource : undefined,
    bars,
    minutes,
    basisLines(indicators.rollingBasis?.parameters)
      .map((line) => line.period)
      .join(','),
    historical || basisSource?.live === false,
  );
  const atmIvEnabled = !!gexSource && !!indicators.atmIv?.visible;
  const effectiveIndicators = useMemo(() => {
    const hideBasis = !basisEnabled && !!indicators.rollingBasis?.visible;
    const hideAtmIv = !atmIvEnabled && !!indicators.atmIv?.visible;
    if (!hideBasis && !hideAtmIv) return indicators;
    return {
      ...indicators,
      ...(hideBasis
        ? { rollingBasis: { ...indicators.rollingBasis, visible: false } }
        : {}),
      ...(hideAtmIv ? { atmIv: { ...indicators.atmIv, visible: false } } : {}),
    };
  }, [indicators, basisEnabled, atmIvEnabled]);
  const container = useRef<HTMLDivElement>(null);
  const readout = useRef<ChartReadoutHandle | null>(null);
  const basisReadout = useRef<ChartReadoutHandle | null>(null);
  function updateReadouts(
    time: number | null,
    inside: boolean,
    price?: number | null,
    footprintTime?: number,
    gexStrike?: number | null,
  ) {
    readout.current?.update(time, inside, price, footprintTime, gexStrike);
    basisReadout.current?.update(time, inside);
    indicatorRenderer.current?.setHoveredGexStrike(
      inside ? (gexStrike ?? null) : null,
    );
  }
  const chart = useRef<IChartApi | null>(null);
  const prices = useRef<ISeriesApi<'Candlestick'> | ISeriesApi<'Line'> | null>(
    null,
  );
  const indicatorRenderer = useRef<IndicatorRenderer | null>(null);
  const riskRenderer = useRef<TradeRiskPrimitive | null>(null);
  const previous = useRef<Bar[]>([]);
  const fitAfterIndicators = useRef(false);
  const rangeAfterIndicators = useRef<{ from: number; to: number } | null>(
    null,
  );
  const focused = useRef(false);
  const stopJumpMarker = useRef<(() => void) | null>(null);
  const applyingData = useRef(false);
  const userInput = useRef(false);
  const loadMore = useRef(onLoadMore);
  loadMore.current = onLoadMore;
  const selectReplayTime = useRef(onSelectReplayTime);
  selectReplayTime.current = onSelectReplayTime;
  const updateFrame = useRef(0);
  const dashboardFrame = useRef(0);
  const drawingController = useRef<DrawingController | null>(null);
  const drawingCache = useRef(new Map<string, Drawing[]>());
  const [drawingState, setDrawingState] = useState(EMPTY_DRAWING_STATE);
  const [indicatorDashboards, setIndicatorDashboards] = useState<
    IndicatorDashboard[]
  >([]);
  const [profileViewport, setProfileViewport] = useState({
    identity: '',
    from: 0,
    to: 0,
  });
  const viewport =
    profileViewport.identity === identity
      ? profileViewport
      : { from: Math.max(0, bars.length - 200), to: bars.length - 1 };
  const footprintEnabled =
    !!footprintPluginId && !!indicators.footprint?.visible && !intraday;
  const footprint = useFootprint(
    footprintEnabled ? footprintPluginId : undefined,
    bars[0]?.symbol ?? '',
    duration,
    bars,
    viewport,
    historical,
    identity,
  );
  const firstVisible =
    bars[Math.max(0, Math.min(bars.length - 1, viewport.from))]?.time;
  const lastVisible =
    bars[Math.max(0, Math.min(bars.length - 1, viewport.to))]?.time;
  const gexTime = replay ? bars.at(-1)?.time : lastVisible;
  const gex = useGex(
    indicators.gex?.visible ? gexSource : undefined,
    gexTime === undefined ? undefined : replayBarEnd(gexTime, duration),
    String(indicators.gex?.parameters.scope ?? 'near'),
    historical || gexSource?.live === false,
  );
  const atmIv = useAtmIv(
    atmIvEnabled ? gexSource : undefined,
    duration,
    bars,
    viewport,
    String(indicators.atmIv?.parameters.scope ?? 'near'),
    historical || gexSource?.live === false,
    identity,
  );
  const gexSnapshot = gex && 'snapshot' in gex ? gex.snapshot : undefined;
  const gexProfileReserved =
    !!gexSource &&
    !!indicators.gex?.visible &&
    indicators.gex?.parameters.showProfile !== false;
  const gexProfileVisible = gexProfileReserved && !!gexSnapshot?.strikes.length;
  const trackTradeViewport = useRef(false);
  trackTradeViewport.current =
    footprintEnabled ||
    atmIvEnabled ||
    (!!indicators.volumeProfile?.visible && !intraday);
  const profile = useVolumeProfile(
    volumeProfileSource,
    indicators.volumeProfile,
    firstVisible,
    lastVisible === undefined ? undefined : lastVisible + duration,
    duration,
    historical,
    intraday,
    bars.length ? bars[bars.length - 1].time + duration : undefined,
    identity,
    isNearIndex(symbol),
  );
  const profileWarnings = isNearIndex(symbol)
    ? profile.context.volumeProfile?.warnings
    : undefined;
  useEffect(() => {
    if (!container.current) return;
    const formatTime = (time: number) => {
      const label = readoutTime(time);
      if (intraday) return label.slice(11);
      if (duration < 86400) return label.slice(5);
      return label.slice(0, duration === MONTH_DURATION ? 7 : 10);
    };
    const api = createChart(container.current, {
      autoSize: true,
      layout: { attributionLogo: true },
      grid: {
        vertLines: { visible: false },
        horzLines: { color: '#87948b22' },
      },
      rightPriceScale: { borderVisible: false },
      timeScale: {
        timeVisible: duration < 86400,
        secondsVisible: false,
        borderVisible: false,
        rightOffset: hasStrategyHints ? 18 : 5,
        tickMarkFormatter: formatTime,
      },
      localization: {
        locale: 'zh-CN',
        timeFormatter: formatTime,
      },
      crosshair: { mode: 0 },
    });
    chart.current = api;
    const onCrosshairMove = (event: MouseEventParams) => {
      const id = event.hoveredInfo?.objectId;
      const hit =
        typeof id === 'string' && id.startsWith('footprint:')
          ? id.split(':')
          : null;
      const gexRaw =
        typeof id === 'string' && id.startsWith('gex:')
          ? Number(id.slice(4))
          : null;
      const gexStrike =
        gexRaw !== null && Number.isFinite(gexRaw) ? gexRaw : null;
      updateReadouts(
        typeof event.time === 'number'
          ? barStartTime(event.time, duration)
          : null,
        event.point !== undefined,
        hit
          ? Number(hit[2])
          : event.paneIndex === 0 && event.point
            ? prices.current?.coordinateToPrice(event.point.y)
            : null,
        hit ? Number(hit[1]) : undefined,
        gexStrike,
      );
    };
    api.subscribeCrosshairMove(onCrosshairMove);
    const onClick = (event: MouseEventParams) => {
      if (
        !selectReplayTime.current ||
        event.paneIndex !== 0 ||
        typeof event.time !== 'number'
      )
        return;
      const time = barStartTime(event.time, duration);
      if (previous.current.some((bar) => bar.time === time))
        selectReplayTime.current(time);
    };
    api.subscribeClick(onClick);
    let previousRange: LogicalRange | null = null;
    let edgeTimer: ReturnType<typeof setTimeout>;
    let profileTimer: ReturnType<typeof setTimeout> | undefined;
    let latestRange: LogicalRange | null = null;
    const pendingEdges = new Set<PageDirection>();
    const onRangeChange = (range: LogicalRange | null) => {
      latestRange = range;
      // Show cached intervals during a continuous drag. The data loaders
      // independently debounce network reads until the range settles.
      if (!range || !trackTradeViewport.current) {
        clearTimeout(profileTimer);
        profileTimer = undefined;
      }
      if (range && profileTimer === undefined) {
        profileTimer = setTimeout(
          () => {
            profileTimer = undefined;
            if (!latestRange) return;
            const from = Math.floor(latestRange.from),
              to = Math.ceil(latestRange.to);
            setProfileViewport((old) =>
              old.identity === identity && old.from === from && old.to === to
                ? old
                : { identity, from, to },
            );
          },
          trackTradeViewport.current ? 60 : 150,
        );
      }
      const oldRange = previousRange;
      previousRange = range;
      const requestedByUser = userInput.current;
      userInput.current = false;
      if (applyingData.current) {
        clearTimeout(edgeTimer);
        pendingEdges.clear();
        return;
      }
      if (intraday || !requestedByUser || !range || !oldRange) return;
      if (range.from < oldRange.from && range.from < 20)
        pendingEdges.add('before');
      if (range.to > oldRange.to && range.to > previous.current.length - 21)
        pendingEdges.add('after');
      clearTimeout(edgeTimer);
      edgeTimer = setTimeout(() => {
        for (const direction of pendingEdges) loadMore.current?.(direction);
        pendingEdges.clear();
      }, 120);
    };
    api.timeScale().subscribeVisibleLogicalRangeChange(onRangeChange);
    const colors = () => {
      const style = getComputedStyle(container.current!);
      api.applyOptions({
        layout: {
          background: {
            type: ColorType.Solid,
            color: style.getPropertyValue('--card').trim() || '#ffffff',
          },
          textColor:
            style.getPropertyValue('--muted-foreground').trim() || '#5e6b63',
        },
      });
    };
    colors();
    const observer = new MutationObserver(colors);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    const tick = Number.isFinite(priceTick) && priceTick > 0 ? priceTick : 0.01;
    const priceFormat: PriceFormat = {
      type: 'price',
      minMove: tick,
      precision: pricePrecision(tick),
    };
    prices.current = intraday
      ? api.addSeries(LineSeries, {
          color: '#3b82f6',
          lineWidth: 2,
          title: '分时',
          priceFormat,
        })
      : api.addSeries(CandlestickSeries, {
          upColor: '#cc3e4d',
          downColor: '#248659',
          borderVisible: false,
          wickUpColor: '#cc3e4d',
          wickDownColor: '#248659',
          priceFormat,
        });
    api.panes()[0].setStretchFactor(3);
    riskRenderer.current = new TradeRiskPrimitive();
    prices.current.attachPrimitive(riskRenderer.current);
    indicatorRenderer.current = new IndicatorRenderer(
      api,
      priceFormat,
      duration,
      prices.current,
      undefined,
      (dashboards) => {
        cancelAnimationFrame(dashboardFrame.current);
        dashboardFrame.current = requestAnimationFrame(() =>
          setIndicatorDashboards(dashboards),
        );
      },
    );
    drawingController.current = showDrawingTools
      ? new DrawingController(
          api,
          prices.current,
          container.current,
          drawingScope,
          drawingSharedScope,
          drawingCache.current,
          setDrawingState,
        )
      : null;
    previous.current = [];
    fitAfterIndicators.current = false;
    rangeAfterIndicators.current = null;
    focused.current = false;
    userInput.current = false;
    return () => {
      clearTimeout(edgeTimer);
      clearTimeout(profileTimer);
      cancelAnimationFrame(updateFrame.current);
      cancelAnimationFrame(dashboardFrame.current);
      stopJumpMarker.current?.();
      stopJumpMarker.current = null;
      api.timeScale().unsubscribeVisibleLogicalRangeChange(onRangeChange);
      api.unsubscribeCrosshairMove(onCrosshairMove);
      api.unsubscribeClick(onClick);
      observer.disconnect();
      drawingController.current?.dispose();
      drawingController.current = null;
      indicatorRenderer.current?.dispose();
      indicatorRenderer.current = null;
      if (riskRenderer.current)
        prices.current?.detachPrimitive(riskRenderer.current);
      riskRenderer.current = null;
      api.remove();
      chart.current = null;
      prices.current = null;
      previous.current = [];
      fitAfterIndicators.current = false;
    };
  }, [
    identity,
    priceTick,
    duration,
    intraday,
    drawingScope,
    drawingSharedScope,
    showDrawingTools,
    hasStrategyHints,
  ]);
  useEffect(() => {
    const baseOffset = hasStrategyHints ? 18 : 5;
    chart.current?.timeScale().applyOptions({
      rightOffset: gexProfileReserved ? Math.max(baseOffset, 22) : baseOffset,
    });
  }, [
    gexProfileReserved,
    hasStrategyHints,
    identity,
    priceTick,
    duration,
    intraday,
    drawingScope,
    drawingSharedScope,
    showDrawingTools,
  ]);
  const pickingReplay = !!onSelectReplayTime;
  useEffect(() => {
    drawingController.current?.setEnabled(!pickingReplay);
    if (pickingReplay) container.current?.focus({ preventScroll: true });
  }, [
    pickingReplay,
    identity,
    priceTick,
    duration,
    intraday,
    drawingScope,
    drawingSharedScope,
    showDrawingTools,
    hasStrategyHints,
  ]);
  useEffect(() => {
    if (!prices.current) return;
    if (!bars.length) {
      prices.current.setData([]);
      drawingController.current?.updateBars([]);
      previous.current = [];
      return;
    }
    const point = (bar: Bar) => ({
      time: barLabelTime(bar.time, duration) as UTCTimestamp,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      value: bar.close,
    });
    const old = previous.current;
    applyingData.current = true;
    cancelAnimationFrame(updateFrame.current);
    updateFrame.current = requestAnimationFrame(() => {
      applyingData.current = false;
    });
    const range = chart.current?.timeScale().getVisibleLogicalRange();
    const oldByTime = new Map(old.map((bar) => [bar.time, bar]));
    const lastTime = old.at(-1)?.time;
    const historicalChanged =
      old.length > 0 &&
      bars.some(
        (bar) =>
          bar.time < lastTime! &&
          (() => {
            const prev = oldByTime.get(bar.time);
            return (
              !prev ||
              prev.open !== bar.open ||
              prev.high !== bar.high ||
              prev.low !== bar.low ||
              prev.close !== bar.close ||
              prev.volume !== bar.volume ||
              prev.amount !== bar.amount
            );
          })(),
      );
    const newSession = intraday && old[0]?.time !== bars[0].time;
    const appended =
      lastTime === undefined
        ? 0
        : bars.filter((bar) => bar.time > lastTime).length;
    const truncated =
      bars.length < old.length ||
      (lastTime !== undefined && bars.at(-1)!.time < lastTime);
    if (
      !old.length ||
      historicalChanged ||
      newSession ||
      appended > 1 ||
      truncated
    ) {
      prices.current.setData(bars.map(point));
      if (!old.length || newSession) fitAfterIndicators.current = true;
      else if (range) {
        const prependCount = bars.filter(
          (bar) => bar.time < old[0].time,
        ).length;
        rangeAfterIndicators.current = {
          from: range.from + prependCount,
          to: range.to + prependCount,
        };
      }
    } else {
      for (const bar of bars.filter((value) => value.time >= lastTime!)) {
        prices.current.update(point(bar));
      }
      if (historical && range) rangeAfterIndicators.current = range;
    }
    if (replay && old.length && range) {
      // Follow the revealed edge while retaining the user's zoom. A pan into
      // earlier history stays put until the replay edge leaves the viewport.
      const delta = bars.length - old.length;
      rangeAfterIndicators.current =
        range.to >= old.length - 1 || bars.length - 1 < range.from
          ? { from: range.from + delta, to: range.to + delta }
          : range;
    }
    previous.current = bars;
    drawingController.current?.updateBars(bars);
  }, [
    bars,
    identity,
    priceTick,
    intraday,
    historical,
    duration,
    drawingScope,
    drawingSharedScope,
    replay,
  ]);
  useEffect(() => {
    indicatorRenderer.current?.update(bars, effectiveIndicators, {
      ...profile.context,
      footprint: footprint.data,
      gex,
      atmIv: atmIv.points,
      basis: basis.points,
    });
    // Fit only after all series drop the previous session's timestamps.
    if (fitAfterIndicators.current) {
      chart.current?.timeScale().fitContent();
      fitAfterIndicators.current = false;
    }
    if (rangeAfterIndicators.current) {
      chart.current
        ?.timeScale()
        .setVisibleLogicalRange(rangeAfterIndicators.current);
      rangeAfterIndicators.current = null;
    }
    if (!focused.current && targetTime !== null) {
      const range = centeredRange(bars, targetTime);
      if (range && chart.current) {
        chart.current.timeScale().setVisibleLogicalRange(range);
        if (!intraday)
          stopJumpMarker.current = flashJumpMarker(
            chart.current,
            targetTime,
            duration,
          );
        focused.current = true;
      }
    }
  }, [
    bars,
    effectiveIndicators,
    gex,
    atmIv.points,
    basis.points,
    profile.context,
    footprint.data,
    identity,
    priceTick,
    intraday,
    targetTime,
    duration,
    historical,
    drawingScope,
    drawingSharedScope,
  ]);
  useEffect(() => {
    const series = prices.current;
    if (!series || !trade) return;
    const visibleMarkers = tradeMarkers(
      trade,
      bars,
      duration,
      priceTick,
      markerTimes,
    );
    const markers = createSeriesMarkers(series, visibleMarkers);
    const lines: IPriceLine[] = [];
    if (!replay || visibleMarkers.some((marker) => marker.color === '#2563eb'))
      lines.push(
        series.createPriceLine({
          price: trade.entry_price,
          color: '#2563eb',
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: '入场',
        }),
      );
    if (
      trade.exit_price !== null &&
      (!replay || visibleMarkers.some((marker) => marker.color === '#d97706'))
    )
      lines.push(
        series.createPriceLine({
          price: trade.exit_price,
          color: '#d97706',
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: exitMarkerLabel(trade.exit_reason),
        }),
      );
    return () => {
      markers.detach();
      for (const line of lines) series.removePriceLine(line);
    };
  }, [
    trade,
    markerTimes,
    bars,
    duration,
    identity,
    priceTick,
    intraday,
    drawingScope,
    drawingSharedScope,
    showDrawingTools,
    replay,
  ]);
  useEffect(() => {
    const series = prices.current;
    if (!series || (!strategyHints && !paperFills?.fills.length)) return;
    const visible = strategyHintMarkers(
      strategyHints?.filter(
        (hint) => !hiddenStrategyIds?.has(hint.attachment_id ?? hint.id),
      ) ?? [],
      bars,
      duration,
      priceTick,
    );
    if (paperFills?.fills.length) {
      for (const marker of paperTradeMarkers(
        paperFills,
        bars,
        duration,
        priceTick,
      ))
        visible.push(marker);
      visible.sort((a, b) => a.time - b.time);
    }
    const markers = createSeriesMarkers(series, visible);
    return () => markers.detach();
  }, [
    strategyHints,
    paperFills,
    hiddenStrategyIds,
    bars,
    duration,
    priceTick,
    identity,
    intraday,
    drawingScope,
    drawingSharedScope,
    showDrawingTools,
  ]);
  useEffect(() => {
    riskRenderer.current?.setDrawings([
      ...(trade && riskLevels
        ? tradeRiskDrawings(trade, riskLevels, bars, duration, priceTick)
        : []),
      ...strategyHintDrawings(
        strategyHints?.filter(
          (hint) => !hiddenStrategyIds?.has(hint.attachment_id ?? hint.id),
        ) ?? [],
        bars,
        duration,
        priceTick,
      ),
    ]);
  }, [
    trade,
    riskLevels,
    strategyHints,
    hiddenStrategyIds,
    bars,
    duration,
    identity,
    priceTick,
    intraday,
    drawingScope,
    drawingSharedScope,
    showDrawingTools,
  ]);
  return (
    <div className={`relative flex min-w-0 flex-1 ${className}`}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ChartReadout
          footprint={footprintEnabled ? footprint : undefined}
          gexSnapshot={gexProfileVisible ? gexSnapshot : undefined}
          atmIv={
            atmIvEnabled
              ? {
                  ...atmIv,
                  color: String(
                    indicators.atmIv?.parameters.color || '#8b5cf6',
                  ),
                }
              : undefined
          }
          key={identity}
          ref={readout}
          bars={bars}
          priceTick={priceTick}
          replay={replay}
        />
        <div className="relative min-h-0 flex-1">
          <div
            ref={container}
            tabIndex={0}
            onPointerDownCapture={() => {
              userInput.current = true;
            }}
            onPointerMoveCapture={(event) => {
              if (!event.buttons) return;
              userInput.current = true;
              // Drawing drags consume native chart events; keep their readout live too.
              const bounds = event.currentTarget.getBoundingClientRect();
              const api = chart.current;
              const x = event.clientX - bounds.left - (api ? paneLeft(api) : 0);
              const y = event.clientY - bounds.top;
              const inside =
                !!api &&
                x >= 0 &&
                x < api.timeScale().width() &&
                y >= 0 &&
                y < bounds.height;
              const time = inside ? api!.timeScale().coordinateToTime(x) : null;
              updateReadouts(
                typeof time === 'number' ? barStartTime(time, duration) : null,
                inside,
                inside && api && y < api.panes()[0].getHeight()
                  ? prices.current?.coordinateToPrice(y)
                  : null,
              );
            }}
            onPointerLeave={() => updateReadouts(null, false)}
            onWheelCapture={() => {
              userInput.current = true;
            }}
            className={`h-full min-w-0 focus-visible:outline-2 focus-visible:outline-ring ${pickingReplay ? 'cursor-crosshair' : ''}`}
            aria-label={
              intraday
                ? 'TradingView 分时走势与技术指标图表'
                : 'TradingView K 线与技术指标图表'
            }
          />
          <IndicatorDashboards
            symbol={symbol}
            dashboards={indicatorDashboards}
          />
          {!!bars.length && showDrawingTools && !pickingReplay && (
            <div className="pointer-events-none absolute inset-x-2 top-2 z-20 flex flex-col items-start gap-1">
              {drawingState.noteTarget && (
                <NoteEditor
                  key={`${identity}:${drawingState.selected ?? 'new'}`}
                  {...drawingState.noteTarget}
                  priceTick={priceTick}
                  onSave={(text) => drawingController.current?.saveNote(text)}
                  onCancelCreate={() =>
                    drawingController.current?.setTool('cursor')
                  }
                  onClose={() =>
                    container.current?.focus({ preventScroll: true })
                  }
                />
              )}
              {drawingState.selected && (
                <DrawingSelectionToolbar
                  isNote={drawingState.noteTarget !== null}
                  color={drawingState.selectedColor}
                  onColor={(color) => {
                    drawingController.current?.setSelectedColor(color);
                    container.current?.focus({ preventScroll: true });
                  }}
                  onDelete={() => {
                    drawingController.current?.deleteSelected();
                    container.current?.focus({ preventScroll: true });
                  }}
                />
              )}
              <DrawingHint state={drawingState} />
            </div>
          )}
          {pickingReplay && (
            <div
              className="pointer-events-none absolute top-2 left-2 rounded-md border bg-card px-2 py-1 text-xs text-foreground"
              role="status"
            >
              点选 K 线开始回放
            </div>
          )}
        </div>
        {!!profileWarnings?.length && (
          <div
            role="status"
            title={profileWarnings.join('\n')}
            className="border-t px-3 py-1 text-xs text-muted-foreground"
          >
            <span className="font-medium text-foreground">成交量分布</span>
            {' · '}
            {profileWarnings[0]}
            {profileWarnings.length > 1 && <> {profileWarnings.at(-1)}</>}
          </div>
        )}
        {basisEnabled && (
          <BasisReadout
            key={identity}
            ref={basisReadout}
            parameters={indicators.rollingBasis.parameters}
            points={basis.points}
            time={bars.at(-1)?.time}
            message={basis.message}
          />
        )}
      </div>
      {!!bars.length && showDrawingTools && (
        <DrawingToolbar
          key={drawingScope}
          disabled={pickingReplay}
          state={drawingState}
          onTool={(tool) => drawingController.current?.setTool(tool)}
          onDelete={() => drawingController.current?.deleteSelected()}
          onClear={() => drawingController.current?.clear()}
          onCrossPeriod={(value) =>
            drawingController.current?.setCrossPeriod(value)
          }
          onFibonacciOptions={(options) =>
            drawingController.current?.setFibonacciOptions(options)
          }
        />
      )}
    </div>
  );
}
