import { useMemo } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import {
  footprintWindows,
  type FootprintBar,
  type FootprintData,
} from '../../../../footprint';
import type { Bar } from '../../../../shared';
import { replayBarEnd } from '../../../../replay-types';
import {
  TradeViewportCache,
  type TradeInterval,
} from '../../trade-viewport-cache';
import { useTradeViewport } from '../../use-trade-viewport';

export function useFootprint(
  pluginId: string | undefined,
  symbol: string,
  duration: number,
  bars: readonly Bar[],
  viewport: { from: number; to: number },
  historical: boolean,
  identity: string,
) {
  const cache = useMemo(
    () =>
      new TradeViewportCache<FootprintBar>(
        2400,
        (missing) => {
          const newest = footprintWindows(
            missing.map((r) => r.start),
            duration,
          )[0];
          return missing.slice(-newest.length);
        },
        async (batch, signal) => {
          const starts = batch.map((r) => r.start);
          const ends = batch.some(
            (r) => r.end < r.start + duration && duration < 86400,
          )
            ? batch.map((r) => r.end)
            : undefined;
          const data = await pluginRequest<FootprintData>(
            pluginId!,
            '/footprint?symbol=' + encodeURIComponent(symbol),
            {
              method: 'POST',
              body: JSON.stringify({ duration, starts, ends }),
              signal,
            },
          );
          return {
            values: new Map(data.bars.map((b) => [b.time, b])),
            warnings: data.warnings,
          };
        },
        'Footprint 分笔读取失败。',
      ),
    [pluginId, symbol, duration, identity],
  );
  const { from, to } = viewport;
  const intervals = useMemo<TradeInterval[]>(() => {
    if (!pluginId) return [];
    const first = Math.max(0, from);
    return bars.slice(first, Math.max(0, to + 1)).map(({ time }, offset) => {
      const end = replayBarEnd(time, duration);
      const next = bars[first + offset + 1]?.time;
      return {
        start: time,
        end: duration < 86400 && next !== undefined ? Math.min(end, next) : end,
      };
    });
  }, [bars, duration, from, to, pluginId]);
  const view = useTradeViewport(cache, intervals, historical);
  const data = useMemo(
    () => ({ bars: view.values, warnings: view.warnings }),
    [view],
  );
  return {
    data: pluginId ? data : undefined,
    message: view.warnings[0] ?? (view.pending ? '正在读取足迹分笔…' : ''),
  };
}
