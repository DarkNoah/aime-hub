import { useMemo } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import type { AtmIvPoint, AtmIvSeries } from '../../../../gex';
import { indexOptionFamily } from '../../../../option-families';
import { replayBarEnd } from '../../../../replay-types';
import type { Bar } from '../../../../shared';
import { useMarketView } from '../../../use-market-view';
import type { GexSource } from '../gex/use-gex';
import {
  TradeViewportCache,
  type TradeInterval,
} from '../../trade-viewport-cache';
import { useTradeViewport } from '../../use-trade-viewport';

const EMPTY = new Map<number, AtmIvPoint>();

export function useAtmIv(
  source: GexSource | undefined,
  duration: number,
  bars: readonly Bar[],
  viewport: { from: number; to: number },
  scope: string,
  historical: boolean,
  identity: string,
) {
  const { pluginId = '', symbol = '' } = source ?? {};
  const family = indexOptionFamily(symbol);
  useMarketView(
    pluginId,
    family?.future && source?.live && !historical ? family.underlying : '',
    0,
  );
  const batchSize = duration >= 3600 ? 30 : 120;
  const cache = useMemo(
    () =>
      new TradeViewportCache<AtmIvPoint>(
        2400,
        (missing) => missing.slice(-batchSize),
        async (batch, signal) => {
          const starts = batch.map((r) => r.start);
          const ends = batch.map((r) => r.end);
          const asOf = historical ? Math.max(...ends) : undefined;
          const data = await pluginRequest<AtmIvSeries>(
            pluginId,
            '/atm-iv?symbol=' + encodeURIComponent(symbol),
            {
              method: 'POST',
              body: JSON.stringify({
                duration,
                starts,
                ends,
                scope: scope === 'next' ? 'next' : 'near',
                ...(asOf !== undefined ? { asOf } : {}),
              }),
              signal,
            },
          );
          return {
            values: new Map(data.points.map((p) => [p.time, p])),
            warnings: data.message ? [data.message] : [],
          };
        },
        '平值隐波读取失败。',
      ),
    [pluginId, symbol, duration, scope, historical, identity, batchSize],
  );
  const { from, to } = viewport;
  const intervals = useMemo<TradeInterval[]>(() => {
    if (!pluginId || !symbol || !bars.length) return [];
    const first = Math.max(0, from - 20);
    const last = Math.min(bars.length - 1, to + 20);
    if (last < first) return [];
    return bars.slice(first, last + 1).map(({ time }, offset) => {
      const end = replayBarEnd(time, duration);
      const next = bars[first + offset + 1]?.time;
      return {
        start: time,
        end: duration < 86400 && next !== undefined ? Math.min(end, next) : end,
      };
    });
  }, [bars, duration, from, to, pluginId, symbol]);
  const view = useTradeViewport(cache, intervals, historical);
  const points = useMemo(() => {
    if (!pluginId || !symbol || !view.values.length) return EMPTY;
    return new Map(view.values.map((p) => [p.time, p]));
  }, [pluginId, symbol, view.values]);
  return {
    points,
    message: view.warnings[0] ?? (view.pending ? '正在读取平值隐波…' : ''),
  };
}
