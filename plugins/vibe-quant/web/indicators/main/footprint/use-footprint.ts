import { useEffect, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import { footprintWindows, type FootprintData } from '../../../../footprint';
import type { Bar } from '../../../../shared';
import { replayBarEnd } from '../../../../replay-types';

export function useFootprint(
  pluginId: string | undefined,
  symbol: string,
  duration: number,
  bars: readonly Bar[],
  viewport: { from: number; to: number },
  historical: boolean,
) {
  // Bar revisions do not change the request unless a visible timestamp changes.
  const times = pluginId
    ? bars
        .slice(Math.max(0, viewport.from), Math.max(0, viewport.to + 1))
        .map((b) => b.time)
        .join(',')
    : '';
  const key = times ? [pluginId, symbol, duration, times].join('|') : '';
  const [loaded, setLoaded] = useState<{
    key: string;
    data: FootprintData;
    pending: boolean;
  }>();
  useEffect(() => {
    if (!pluginId || !key) return;
    const id = pluginId;
    const windows = footprintWindows(times.split(',').map(Number), duration);
    const batches = new Map<number, FootprintData>();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      let refresh = false;
      for (const [i, starts] of windows.entries()) {
        const recent =
          !historical &&
          replayBarEnd(starts.at(-1)!, duration) >= Date.now() / 1000 - 86400;
        refresh ||= recent;
        if (!recent && batches.has(i)) continue;
        let data: FootprintData;
        try {
          data = await pluginRequest<FootprintData>(
            id,
            '/footprint?symbol=' + encodeURIComponent(symbol),
            {
              method: 'POST',
              body: JSON.stringify({ duration, starts }),
              signal: controller.signal,
            },
          );
        } catch {
          data = { bars: [], warnings: ['Footprint 分笔读取失败。'] };
        }
        if (controller.signal.aborted) return;
        batches.set(i, data);
        const results = [...batches.values()];
        setLoaded({
          key,
          data: {
            bars: results.flatMap((d) => d.bars),
            warnings: [...new Set(results.flatMap((d) => d.warnings))],
          },
          pending: batches.size < windows.length,
        });
      }
      if (refresh && !controller.signal.aborted)
        timer = setTimeout(read, 30_000);
    }
    timer = setTimeout(read, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, times, pluginId, symbol, duration, historical]);
  const result = key && key === loaded?.key ? loaded : undefined;
  const message = key
    ? result?.data.warnings[0] ||
      (!result || result.pending ? '正在读取足迹分笔…' : '')
    : '';
  return { data: result?.data, message };
}
