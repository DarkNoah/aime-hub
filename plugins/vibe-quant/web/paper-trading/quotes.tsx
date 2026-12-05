import { useEffect, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import type { Engine } from '../../shared';
import type { PaperMark } from '../../paper-trading';
import { useMarketView } from '../use-market-view';

export function PositionSubscription({
  pluginId,
  symbol,
  engine,
}: {
  pluginId: string;
  symbol: string;
  engine: Engine;
}) {
  useMarketView(pluginId, symbol, 0, engine, 'paper');
  return null;
}

export function usePaperMarks(
  pluginId: string,
  engine: Engine | undefined,
  symbols: string[],
  openingSymbol?: string,
) {
  const key = [...new Set(symbols.filter(Boolean))].sort().join(',');
  const [snapshot, setSnapshot] = useState<{
    key: string;
    marks: Map<string, PaperMark>;
    failed?: boolean;
  }>();
  useEffect(() => {
    if (!key || !engine) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const items = key.split(',');
    async function poll() {
      try {
        const requests: Promise<PaperMark[]>[] = [];
        for (let i = 0; i < items.length; i += 64) {
          requests.push(
            pluginRequest<PaperMark[]>(pluginId, '/paper-trading/marks', {
              method: 'POST',
              signal: abort.signal,
              body: JSON.stringify({
                engine,
                symbols: items.slice(i, i + 64),
                openingSymbol,
              }),
            }),
          );
        }
        const marks = (await Promise.all(requests)).flat();
        if (!abort.signal.aborted)
          setSnapshot({ key, marks: new Map(marks.map((m) => [m.symbol, m])) });
      } catch {
        if (!abort.signal.aborted)
          setSnapshot({ key, marks: new Map(), failed: true });
      }
      if (!abort.signal.aborted)
        timer = setTimeout(poll, document.hidden ? 10000 : 2000);
    }
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [pluginId, engine, key, openingSymbol]);
  return snapshot?.key === key ? snapshot : undefined;
}
