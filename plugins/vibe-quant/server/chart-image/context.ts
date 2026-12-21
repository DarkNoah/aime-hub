import { marketEngine, marketEngines } from '../market-engines.js';
import type { ChartImageExtras } from '../../chart-image.js';
import { basisProduct, parseBasisReferences } from '../../rolling-basis.js';
import { isNearIndex, type Bar, type Instrument } from '../../shared.js';
import {
  profileWindow,
  PROFILE_RANGES,
  type ProfileRange,
} from '../../volume-profile.js';
import { defaultParameters } from '../../web/indicators/preferences.js';
import { volumeProfileIndicator } from '../../web/indicators/main/volume-profile.js';
import { rollingBasisIndicator } from '../../web/indicators/sub/rolling-basis.js';
import type { MarketStore } from '../clickhouse.js';
import type { QuantConfig } from '../config.js';
import { readRollingBasis } from '../rolling-basis.js';
import { readGex } from '../gex/snapshot.js';
import { readAtmIvSeries } from '../gex/series.js';
import { gexUnavailable, isBinanceAnalytics, supportsGex } from '../../gex.js';
import { replayBarEnd } from '../../replay-types.js';
import type { TradeReader } from '../trades/service.js';
import { footprintWindows, type FootprintData } from '../../footprint.js';
import { readFootprint } from '../footprint.js';
import { readVolumeProfile } from '../volume-profile.js';

export interface ChartExtrasRequest {
  bars: Bar[];
  indicators: string[];
  instrument: Instrument;
  asOf: number;
  signal: AbortSignal;
}

export async function readChartExtras(
  store: MarketStore,
  config: QuantConfig,
  trades: TradeReader,
  { bars, indicators, instrument, asOf, signal }: ChartExtrasRequest,
): Promise<ChartImageExtras> {
  const extras: ChartImageExtras = { warnings: [] };
  const { time: first, symbol, duration } = bars[0];
  const engine = marketEngine(config, symbol);
  const last = bars.at(-1)!.time;
  if (
    (engine !== 'binance' || isBinanceAnalytics(symbol)) &&
    indicators.includes('footprint')
  ) {
    const result: FootprintData = { bars: [], warnings: [] };
    for (const starts of footprintWindows(
      bars.map((b) => b.time),
      duration,
    )) {
      signal.throwIfAborted();
      const batch = isBinanceAnalytics(symbol)
        ? await store.binanceIndicators.footprint(
            symbol,
            starts,
            duration,
            asOf,
          )
        : await readFootprint(
            store,
            symbol,
            starts,
            duration,
            trades,
            signal,
            asOf,
          );
      result.bars.push(...batch.bars);
      result.warnings.push(...batch.warnings);
    }
    extras.footprint = {
      bars: result.bars,
      warnings: [...new Set(result.warnings)],
    };
  }
  if (indicators.includes('gex')) {
    extras.gex = supportsGex(symbol, marketEngines(config))
      ? await readGex(
          store,
          symbol,
          Math.min(asOf, replayBarEnd(last, duration)),
          'near',
          signal,
          config.engine,
        )
      : { message: gexUnavailable };
  }
  if (indicators.includes('atmIv')) {
    if (!supportsGex(symbol, marketEngines(config))) {
      extras.warnings.push(gexUnavailable);
    } else {
      const step = duration >= 3600 ? 30 : 120;
      const cutoff = Math.min(asOf, replayBarEnd(last, duration));
      const points = [];
      let message: string | undefined;
      for (let i = 0; i < bars.length; i += step) {
        signal.throwIfAborted();
        const batch = await readAtmIvSeries(
          store,
          symbol,
          {
            starts: bars.slice(i, i + step).map((b) => b.time),
            duration,
            scope: 'near',
            asOf: cutoff,
          },
          signal,
          config.engine,
        );
        points.push(...batch.points);
        if (batch.message) message = batch.message;
      }
      extras.atmIv = points;
      if (message) extras.warnings.push(message);
      else if (!points.length)
        extras.warnings.push('所选范围缺少可计算平值隐波的期权行情。');
    }
  }
  if (engine !== 'binance' && indicators.includes(volumeProfileIndicator.id)) {
    const settings = defaultParameters(volumeProfileIndicator);
    const range = settings.range as ProfileRange;
    const end = last + duration;
    const window = profileWindow(
      first,
      end,
      PROFILE_RANGES[range],
      asOf,
      Boolean(settings.showCurrent),
      isNearIndex(symbol),
    );
    if (window.clipped)
      extras.warnings.push('成交量分布仅显示所选范围右侧最多 60 天 / 240 段。');
    if (window.to > window.from) {
      extras.volumeProfile = await readVolumeProfile(
        store,
        engine,
        symbol,
        {
          from: window.from,
          to: window.to,
          range,
          rowSize: Number(settings.rowSize),
          valueAreaVolume: Number(settings.valueAreaVolume),
        },
        trades,
        signal,
        instrument.underlying,
      );
    }
    if (
      !extras.volumeProfile?.segments.length &&
      !extras.volumeProfile?.warnings.length
    )
      extras.warnings.push('所选范围没有可绘制的完整成交量分布区间。');
  }
  if (indicators.includes(rollingBasisIndicator.id)) {
    const product = basisProduct(symbol);
    const spot =
      product &&
      parseBasisReferences(config.basisSpotReferences ?? '')[product];
    if (!spot || !['future', 'continuous'].includes(instrument.kind)) {
      extras.warnings.push('滚动升贴水率需要有现货配对的期货合约或主连。');
    } else {
      const minutes = Number(defaultParameters(rollingBasisIndicator).minutes);
      // Read only the days actually displayed, including each day's own basis warm-up.
      const days = new Map<number, { from: number; to: number }>();
      for (const { time } of bars) {
        const day = Math.floor(time / 86400);
        const bounds = days.get(day);
        if (bounds) bounds.to = time;
        else days.set(day, { from: time, to: time });
      }
      extras.basis = [];
      for (const bounds of days.values()) {
        signal.throwIfAborted();
        extras.basis.push(
          ...(await readRollingBasis(
            store,
            engine,
            instrument,
            spot,
            { ...bounds, symbol, minutes, live: '0' },
            signal,
            undefined,
            marketEngine(config, spot),
          )),
        );
      }
      if (extras.basis.some((p) => p.spotCloseOnly))
        extras.warnings.push(
          '部分现货指数采用通达信历史分时收盘价，缺少高低价时不生成波动信号。',
        );
      if (!extras.basis.length)
        extras.warnings.push('所选范围缺少同一分钟的期现配对行情。');
    }
  }
  return extras;
}
