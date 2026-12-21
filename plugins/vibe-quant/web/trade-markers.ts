import type { SeriesMarker, UTCTimestamp } from 'lightweight-charts';
import { optionContractTargets } from '../option-families';
import { paperQuantityUnit, type PaperFill } from '../paper-trading';
import type { TradeRecord, TradeReplay } from '../strategy-types';
import { tradeExitAnchor } from '../strategy-types';
import { exitMarkerLabel } from './trade-exit';
import {
  continuousFamily,
  isPerpetual,
  MONTH_DURATION,
  type Bar,
  type Engine,
} from '../shared';
import { barIndexAtOrBefore, barLabelTime } from './chart-time';
import { pricePrecision } from './readout-format';

/** Match a fill to the candle interval provided by the market data source. */
export function tradeCandleTime(time: number, bars: Bar[], duration: number) {
  const index = barIndexAtOrBefore(bars, time);
  if (index < 0) return null;
  const bar = bars[index];
  const local = new Date((bar.time + 8 * 3600) * 1000);
  const end =
    duration >= 86400 && bars[index + 1]
      ? bars[index + 1].time
      : duration === MONTH_DURATION
        ? Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) / 1000 -
          8 * 3600
        : bar.time + duration;
  return time < end ? bar.time : null;
}

export interface PaperChartFills {
  symbol: string;
  fills: readonly PaperFill[];
}

function matchesPaperChart(fill: PaperFill, symbol: string, engine: Engine) {
  const sameEngine = fill.engine === engine;
  if (fill.symbol === symbol) return sameEngine;
  if (fill.kind === 'crypto')
    return (
      sameEngine && isPerpetual(fill.symbol) && fill.symbol === symbol + '-PERP'
    );

  let contract = fill.symbol;
  if (fill.kind === 'option') {
    const targets = optionContractTargets(fill.symbol);
    const underlying = fill.underlying || targets?.underlying;
    if (underlying === symbol) {
      // Equity underlyings can be charted by a different provider than their TqSdk options.
      return (
        sameEngine ||
        (fill.engine === 'tqsdk' &&
          (engine === 'tdx' || engine === 'tushare') &&
          /^(SSE|SZSE)\.\d{6}$/.test(symbol))
      );
    }
    contract = targets?.future ?? underlying ?? '';
    if (contract === symbol) return sameEngine;
  } else if (fill.kind !== 'future') return false;

  const family =
    continuousFamily(symbol) ??
    (symbol.startsWith('KQ.i@') ? symbol.slice(5) : undefined);
  return (
    sameEngine &&
    !!family &&
    /^([A-Za-z]+\.[A-Za-z]+(?:-[A-Za-z]+)?)\d{3,4}$/.exec(contract)?.[1] ===
      family
  );
}

export function selectPaperChartFills(
  fills: readonly PaperFill[],
  symbol: string,
  engine: Engine,
): PaperChartFills {
  return {
    symbol,
    fills: fills.filter((fill) => matchesPaperChart(fill, symbol, engine)),
  };
}

export function paperTradeMarkers(
  { symbol, fills }: PaperChartFills,
  bars: Bar[],
  duration: number,
  priceTick: number,
): SeriesMarker<UTCTimestamp>[] {
  const markers: SeriesMarker<UTCTimestamp>[] = [];
  if (bars[0]?.symbol !== symbol) return markers;
  const precision = pricePrecision(priceTick);
  for (const fill of fills) {
    const anchor = tradeCandleTime(fill.quoteTime, bars, duration);
    if (anchor === null) continue;
    const opening = fill.entryId === null;
    const buy = opening === (fill.side === 'long');
    const execution =
      fill.symbol === symbol
        ? fill.price.toFixed(precision)
        : `${fill.symbol} @ ${Number(fill.price.toFixed(8))}`;
    markers.push({
      id: 'paper:' + fill.id,
      time: barLabelTime(anchor, duration) as UTCTimestamp,
      position: buy ? 'belowBar' : 'aboveBar',
      shape: buy ? 'arrowUp' : 'arrowDown',
      color: opening ? '#2563eb' : '#d97706',
      text: `模拟${opening ? '入场' : '离场'} ${execution} × ${fill.quantity}${paperQuantityUnit(fill.kind, fill.symbol)}`,
    });
  }
  return markers;
}

export function tradeMarkers(
  trade: TradeRecord,
  bars: Bar[],
  duration: number,
  priceTick = 0.01,
  markerTimes?: TradeReplay['markerTimes'],
): SeriesMarker<UTCTimestamp>[] {
  const times = new Set(bars.map((bar) => bar.time));
  const price = (value: number) => value.toFixed(pricePrecision(priceTick));
  const long = trade.side === 'long';
  const exitTime = tradeExitAnchor(trade);
  return [
    {
      time: markerTimes
        ? markerTimes.entry
        : tradeCandleTime(trade.entry_time, bars, duration),
      position: long ? 'belowBar' : 'aboveBar',
      shape: long ? 'arrowUp' : 'arrowDown',
      color: '#2563eb',
      text: `入场 ${price(trade.entry_price)}`,
    },
    {
      time:
        exitTime === null
          ? null
          : markerTimes
            ? markerTimes.exit
            : tradeCandleTime(exitTime, bars, duration),
      position: long ? 'aboveBar' : 'belowBar',
      shape: long ? 'arrowDown' : 'arrowUp',
      color: '#d97706',
      text:
        trade.exit_price === null
          ? ''
          : `${exitMarkerLabel(trade.exit_reason)} ${price(trade.exit_price)}`,
    },
  ]
    .filter((marker) => marker.time !== null && times.has(marker.time))
    .map((marker) => ({
      ...marker,
      time: barLabelTime(marker.time!, duration) as UTCTimestamp,
    })) as SeriesMarker<UTCTimestamp>[];
}
