import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { TradeInterval, TradeViewportCache } from './trade-viewport-cache';

export function useTradeViewport<T>(
  cache: TradeViewportCache<T>,
  intervals: readonly TradeInterval[],
  historical: boolean,
) {
  const version = useSyncExternalStore(
    cache.subscribe,
    cache.version,
    cache.version,
  );
  useEffect(() => () => cache.stop(), [cache]);
  useEffect(
    () => cache.setViewport(intervals, historical),
    [cache, intervals, historical],
  );
  return useMemo(() => cache.view(intervals), [cache, intervals, version]);
}
