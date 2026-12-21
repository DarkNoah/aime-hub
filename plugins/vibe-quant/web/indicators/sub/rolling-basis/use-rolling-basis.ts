import { useEffect, useMemo, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import type { BasisMinute } from '../../../../rolling-basis';
import { isNearIndex, type Bar } from '../../../../shared';
import { useMarketView } from '../../../use-market-view';

export interface BasisSource {
  pluginId: string;
  symbol: string;
  spot: string;
  engine: string;
  live?: boolean;
  actual?: string;
}
interface Day {
  through: number;
  points: BasisMinute[];
  fullReadAt: number;
}
const EMPTY = new Map<number, BasisMinute>();

export function useRollingBasis(
  source: BasisSource | undefined,
  bars: readonly Bar[],
  minutes: number,
  windows: string,
  historical: boolean,
) {
  const { pluginId = '', symbol = '', spot = '', engine = '' } = source ?? {};
  const lease = useMarketView(pluginId, !historical ? spot : '', 0, engine);
  const actualLease = useMarketView(
    pluginId,
    !historical ? (source?.actual ?? '') : '',
    0,
    engine,
  );
  const cache = useMemo(
    () => new Map<number, Day>(),
    [pluginId, symbol, spot, engine, minutes, windows, historical],
  );
  const [loaded, setLoaded] = useState<{
    cache: typeof cache;
    bounds: string;
    points: Map<number, BasisMinute>;
    error?: string;
  }>();
  // One request per chart day, including warm-up calculated by the server.
  const bounds = useMemo(() => {
    if (!symbol) return '';
    const ends = new Map<number, number>();
    for (const bar of bars)
      ends.set(Math.floor(bar.time / 86400) * 86400, bar.time);
    return [...ends.values()].join(',');
  }, [bars, symbol]);
  useEffect(() => {
    if (!bounds) return;
    const controller = new AbortController();
    const ends = bounds.split(',').map(Number).reverse();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      let error = '';
      let updated = false;
      for (const [index, to] of ends.entries()) {
        if (controller.signal.aborted) return;
        const day = Math.floor(to / 86400) * 86400;
        const old = cache.get(day);
        const live = !historical && index === 0 && to + 120 > Date.now() / 1000;
        const lastPoint = old?.points.at(-1);
        const retryEmpty =
          !historical &&
          (!lastPoint ||
            (index === 0 && (lastPoint.time < to || lastPoint.provisional))) &&
          Date.now() - (old?.fullReadAt ?? 0) >= 60000;
        if (old && old.through >= to && !live && !retryEmpty) continue;
        const full =
          !old || retryEmpty || (live && Date.now() - old.fullReadAt >= 60000);
        const from = full ? day : Math.max(day, old.through - 120);
        const query = new URLSearchParams({
          symbol,
          from: String(from),
          to: String(to),
          minutes: String(minutes),
          windows,
          previousClose: '1',
          live: live ? '1' : '0',
        });
        try {
          const data = await pluginRequest<{
            spot: string;
            points: BasisMinute[];
          }>(pluginId, '/rolling-basis?' + query, {
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (data.spot !== spot) throw new Error('现货配对已更新');
          cache.set(day, {
            through: to,
            points: [
              ...(full ? [] : old.points.filter((p) => p.time < from)),
              ...data.points,
            ],
            fullReadAt: full ? Date.now() : old.fullReadAt,
          });
          updated = true;
        } catch {
          if (controller.signal.aborted) return;
          error = '配对行情读取失败，正在重试';
          break;
        }
      }
      if (controller.signal.aborted) return;
      setLoaded((previous) => {
        if (
          !updated &&
          previous?.cache === cache &&
          previous.error === error &&
          previous.bounds === bounds
        )
          return previous;
        const points = new Map<number, BasisMinute>();
        for (const to of ends) {
          const day = cache.get(Math.floor(to / 86400) * 86400);
          for (const point of day?.points ?? []) {
            if (
              point.time <= to &&
              (!point.provisional ||
                (!error && point.time + 60 > Date.now() / 1000))
            )
              points.set(point.time, point);
          }
        }
        return { cache, points, error, bounds };
      });
      if (!historical || error)
        timer = setTimeout(
          () => void refresh(),
          document.hidden ? 15000 : 5000,
        );
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [bounds, cache, pluginId, symbol, spot, minutes, windows, historical]);
  const current = loaded?.cache === cache ? loaded : undefined;
  return {
    points: current?.points ?? EMPTY,
    message:
      current?.error ||
      (lease?.view?.mode === 'limit' || actualLease?.view?.mode === 'limit'
        ? '实时订阅名额已满，显示已有分钟行情'
        : lease?.error || actualLease?.error
          ? '配对行情实时订阅暂不可用'
          : !current
            ? '正在读取配对行情…'
            : isNearIndex(symbol) && !current.points.size
              ? `所选范围缺少近月与 ${spot} 同分钟的配对行情`
              : ''),
  };
}
