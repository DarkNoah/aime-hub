import { useEffect, useMemo, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import {
  PROFILE_DAY,
  PROFILE_RANGES,
  PROFILE_SOURCE,
  profileWindow,
  type ProfileRange,
  type ProfileSegment,
  type VolumeProfileData,
} from '../../../../volume-profile';
import {
  TradeViewportCache,
  type TradeInterval,
} from '../../trade-viewport-cache';
import { useTradeViewport } from '../../use-trade-viewport';
import type { IndicatorPreference } from '../../types';

export interface VolumeProfileSource {
  pluginId: string;
  path: string;
}
export function useVolumeProfile(
  source: VolumeProfileSource | undefined,
  preference: IndicatorPreference | undefined,
  first: number | undefined,
  lastEnd: number | undefined,
  duration: number,
  historical: boolean,
  intraday: boolean,
  historyEnd: number | undefined,
  identity: string,
  nearIndex: boolean,
) {
  const enabled = !!preference?.visible && !intraday;
  const range = String(preference?.parameters.range ?? '1d') as ProfileRange;
  const span = PROFILE_RANGES[range] ?? PROFILE_DAY;
  const showCurrent = !!preference?.parameters.showCurrent;
  const rowSize = Number(preference?.parameters.rowSize ?? 30);
  const valueAreaVolume = Number(preference?.parameters.valueAreaVolume ?? 70);
  const [clock, setClock] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!enabled || historical) return;
    const timer = setInterval(
      () => setClock(Math.floor(Date.now() / 1000)),
      30_000,
    );
    return () => clearInterval(timer);
  }, [enabled, historical]);
  const asOf =
    historical && historyEnd !== undefined
      ? Math.min(historyEnd, clock)
      : clock;
  const window =
    first === undefined || lastEnd === undefined
      ? null
      : profileWindow(first, lastEnd, span, asOf, showCurrent, nearIndex);
  const supported =
    duration <= PROFILE_DAY &&
    !(duration === PROFILE_DAY && span < PROFILE_DAY);
  const from = window?.from ?? 0,
    to = Math.floor(window?.to ?? 0);
  const clipped = !!window?.clipped;
  const pluginId = source?.pluginId ?? '',
    path = source?.path ?? '';
  const cache = useMemo(
    () =>
      new TradeViewportCache<ProfileSegment>(
        720,
        (missing) => {
          // One server request per contiguous gap. Never bridge cached segments.
          let i = missing.length - 1;
          while (i > 0 && missing[i - 1].end === missing[i].start) i--;
          return missing.slice(i);
        },
        async (batch, signal) => {
          const query = new URLSearchParams({
            from: String(batch[0].start),
            to: String(batch.at(-1)!.end),
            range,
            rowSize: String(rowSize),
            valueAreaVolume: String(valueAreaVolume),
          });
          const data = await pluginRequest<VolumeProfileData>(
            pluginId,
            path + (path.includes('?') ? '&' : '?') + query,
            { signal },
          );
          return {
            values: new Map(
              data.segments.map((segment) => [segment.start, segment]),
            ),
            warnings: data.warnings,
          };
        },
        '成交量分布读取失败，请稍后重试或检查通达信分笔数据源。',
        nearIndex,
      ),
    [
      identity,
      pluginId,
      path,
      duration,
      range,
      rowSize,
      valueAreaVolume,
      nearIndex,
    ],
  );
  const available = enabled && supported && !!path;
  const intervals = useMemo(() => {
    const result: TradeInterval[] = [];
    if (available)
      for (let start = from; start < to; start += span)
        result.push({ start, end: Math.min(to, start + span) });
    return result;
  }, [available, from, to, span]);
  const view = useTradeViewport(cache, intervals, historical);
  const context = useMemo(
    () => ({
      volumeProfile: enabled
        ? {
            source: PROFILE_SOURCE,
            segments: view.values,
            warnings: [
              ...view.warnings,
              ...(clipped
                ? [
                    '成交量分布仅计算可见范围右侧最多 60 天 / 240 段，请缩小范围查看。',
                  ]
                : []),
              ...(!path ? ['当前图表未提供成交量分布数据源。'] : []),
            ],
          }
        : undefined,
    }),
    [view, enabled, clipped, path],
  );
  return {
    context,
    enabled,
    pending: view.pending,
    count: view.values.length,
  };
}
