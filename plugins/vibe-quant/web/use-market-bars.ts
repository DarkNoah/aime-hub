import { useEffect, useRef, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import { toast } from 'sonner';
import { BAR_PAGE_SIZE, type Bar, type BarWindow } from '../shared';
import { followMarketBars, type ChartBarBatch } from './live-bars';
import { intradayBars } from './chart-period';
import { mergeBars, type PageDirection } from './chart-navigation';

interface BarsView {
  identity: string;
  bars: Bar[];
  loading: boolean;
  error: string;
  beforeLoading: boolean;
  afterLoading: boolean;
  hasBefore: boolean;
  hasAfter: boolean;
  historical: boolean;
  windowRevision: number;
  targetTime: number | null;
  priceTick?: number;
  basisSpot?: string;
}

const emptyView = (identity: string): BarsView => ({
  identity,
  bars: [],
  loading: true,
  error: '',
  beforeLoading: false,
  afterLoading: false,
  hasBefore: true,
  hasAfter: false,
  historical: false,
  windowRevision: 0,
  targetTime: null,
});

interface Session {
  view: BarsView;
  url: string;
  dailyUrl: string;
  revision: number;
  disposed: boolean;
  navigating: boolean;
  requests: Set<AbortController>;
  refresh: () => void;
  pause: () => void;
}

export function useMarketBars({
  pluginId,
  symbol,
  duration,
  intraday,
  identity,
  retry,
  barsPath,
  initialTime = null,
  live = true,
  stream = true,
}: {
  pluginId: string;
  symbol: string;
  duration: number;
  intraday: boolean;
  identity: string;
  retry: number;
  /** An authorized backtest uses the same history reader without a watchlist entry. */
  barsPath?: string;
  initialTime?: number | null;
  live?: boolean;
  stream?: boolean;
}) {
  const [view, setView] = useState(() => emptyView(identity));
  const session = useRef<Session | null>(null);
  const focus = useRef(initialTime);
  const crypto = symbol.startsWith('BINANCE.');
  const minuteLimit = crypto ? 1440 : BAR_PAGE_SIZE;

  function commit(active: Session, changes: Partial<BarsView>) {
    if (active.disposed) return;
    active.view = { ...active.view, ...changes };
    setView(active.view);
  }

  async function request<T>(active: Session, url: string): Promise<T> {
    const controller = new AbortController();
    active.requests.add(controller);
    try {
      return await pluginRequest<T>(pluginId, url, {
        signal: controller.signal,
      });
    } finally {
      active.requests.delete(controller);
    }
  }

  useEffect(() => {
    const path = barsPath ?? `/bars?symbol=${encodeURIComponent(symbol)}`;
    const url = `${path}${path.includes('?') ? '&' : '?'}`;
    const active: Session = {
      view: emptyView(identity),
      url: `${url}duration=${duration}`,
      dailyUrl: `${url}duration=86400`,
      revision: 0,
      disposed: false,
      navigating: false,
      requests: new Set(),
      refresh: () => {},
      pause: () => {},
    };
    session.current = active;
    commit(active, { loading: !!symbol });
    const limit = intraday ? minuteLimit : BAR_PAGE_SIZE;
    let stop: (() => void) | undefined;
    let days: Bar[] = [];
    let receivedSnapshot = false;
    function apply(batch: ChartBarBatch, full: boolean) {
      if (active.disposed || active.navigating || active.view.historical)
        return;
      days = (full ? batch.daily : mergeBars(days, batch.daily)).slice(-2);
      const existing = active.view.bars;
      // A long outage can exceed one page. Drop a disconnected old tail on resnapshot.
      const separated =
        full &&
        batch.bars.length >= limit &&
        existing.length &&
        batch.bars[0].time > existing[existing.length - 1].time;
      const merged = mergeBars(separated ? [] : existing, batch.bars);
      commit(active, {
        bars: intraday
          ? intradayBars(merged.slice(-minuteLimit), days)
          : merged,
        ...(!receivedSnapshot && full
          ? { hasBefore: batch.bars.length >= limit }
          : {}),
        loading: false,
        error: '',
      });
      if (full) receivedSnapshot = true;
    }
    const read = async (): Promise<ChartBarBatch> => {
      const [bars, daily] = await Promise.all([
        request<Bar[]>(active, active.url + '&limit=' + limit),
        intraday && !crypto
          ? request<Bar[]>(active, active.dailyUrl)
          : Promise.resolve([]),
      ]);
      return { bars, daily };
    };
    active.pause = () => {
      stop?.();
      stop = undefined;
    };
    active.refresh = () => {
      if (
        !symbol ||
        active.disposed ||
        active.navigating ||
        active.view.historical ||
        stop
      )
        return;
      const failed = () =>
        commit(active, { loading: false, error: 'K 线读取失败，请重试' });
      if (live && stream && path.startsWith('/bars?')) {
        const streamPath =
          active.url.replace('/bars?', '/bars/stream?') +
          '&limit=' +
          limit +
          (intraday && !crypto ? '&daily=1' : '');
        stop = followMarketBars(
          '/api/plugins/' + encodeURIComponent(pluginId) + streamPath,
          read,
          (batch) => apply(batch, true),
          (batch) => apply(batch, false),
          failed,
        );
      } else {
        let cancelled = false;
        stop = () => {
          cancelled = true;
        };
        void read()
          .then((batch) => {
            if (!cancelled) apply(batch, true);
          })
          .catch(() => {
            if (!cancelled) failed();
          });
      }
    };
    if (symbol && initialTime !== null && focus.current !== null) {
      commit(active, { historical: true });
      void navigate(focus.current);
    } else active.refresh();
    return () => {
      active.disposed = true;
      active.pause();
      for (const controller of active.requests) controller.abort();
    };
    // Each identity owns its requests, pagination and polling lifetime.
  }, [
    pluginId,
    symbol,
    duration,
    intraday,
    identity,
    retry,
    barsPath,
    initialTime,
    live,
    stream,
    crypto,
    minuteLimit,
  ]);

  function current() {
    const active = session.current;
    return active && !active.disposed && active.view.identity === identity
      ? active
      : null;
  }

  async function navigate(time: number | null): Promise<boolean> {
    const active = current();
    if (!active) return false;
    const revision = ++active.revision;
    active.navigating = true;
    active.pause();
    focus.current = time;
    for (const controller of active.requests) controller.abort();
    commit(active, {
      loading: true,
      beforeLoading: false,
      afterLoading: false,
      error: '',
    });
    try {
      const result: BarWindow =
        time !== null && intraday
          ? await intradayWindow(active, time)
          : time === null
            ? {
                bars: await request<Bar[]>(
                  active,
                  `${active.url}&limit=${BAR_PAGE_SIZE}`,
                ),
                targetTime: null,
              }
            : await request<BarWindow>(active, `${active.url}&around=${time}`);
      if (active.disposed || revision !== active.revision) return false;
      if (!result.bars.length) {
        toast.error('该标的暂无可用 K 线');
        return false;
      }
      commit(active, {
        bars: result.bars,
        targetTime: result.targetTime,
        historical: time !== null,
        hasBefore: !intraday,
        hasAfter: !intraday && time !== null,
        priceTick: result.priceTick ?? active.view.priceTick,
        basisSpot: result.basisSpot ?? active.view.basisSpot,
        windowRevision: active.view.windowRevision + 1,
      });
      return true;
    } catch {
      if (!active.disposed && revision === active.revision) {
        commit(active, { error: '行情跳转失败，请重试' });
        toast.error('行情跳转失败，请重试');
      }
      return false;
    } finally {
      if (!active.disposed && revision === active.revision) {
        active.navigating = false;
        commit(active, { loading: false });
        active.refresh();
      }
    }
  }

  async function intradayWindow(
    active: Session,
    time: number,
  ): Promise<BarWindow> {
    const daily = await request<BarWindow>(
      active,
      `${active.dailyUrl}&around=${time}`,
    );
    const day = daily.bars.findLast((bar) => bar.time <= time) ?? daily.bars[0];
    if (!day) return { bars: [], targetTime: null };
    const end = daily.bars.find((bar) => bar.time > day.time)?.time;
    const minutes = await request<Bar[]>(
      active,
      `${active.url}&after=${day.time - 1}&limit=${minuteLimit}`,
    );
    const bars = minutes.filter((bar) => end === undefined || bar.time < end);
    return {
      bars,
      targetTime:
        bars.findLast((bar) => bar.time <= time)?.time ?? bars[0]?.time ?? null,
      priceTick: daily.priceTick,
      basisSpot: daily.basisSpot,
    };
  }

  async function loadMore(direction: PageDirection) {
    const active = current();
    if (!active || intraday || active.navigating || !active.view.bars.length)
      return;
    const loadingKey =
      direction === 'before' ? 'beforeLoading' : 'afterLoading';
    const hasKey = direction === 'before' ? 'hasBefore' : 'hasAfter';
    if (active.view[loadingKey] || !active.view[hasKey]) return;
    const cursor =
      direction === 'before' ? active.view.bars[0] : active.view.bars.at(-1)!;
    const revision = active.revision;
    commit(active, { [loadingKey]: true });
    try {
      const data = await request<Bar[]>(
        active,
        `${active.url}&${direction}=${cursor.time}&limit=${BAR_PAGE_SIZE}`,
      );
      if (active.disposed || revision !== active.revision) return;
      commit(active, {
        bars: mergeBars(active.view.bars, data),
        [hasKey]: data.length === BAR_PAGE_SIZE,
        // Resume the feed after the forward page reaches the live tail.
        ...(live && direction === 'after' && data.length < BAR_PAGE_SIZE
          ? { historical: false }
          : {}),
      });
      active.refresh();
    } catch {
      if (!active.disposed && revision === active.revision)
        toast.error('读取历史行情失败，请再次拖动或点击重试');
    } finally {
      if (!active.disposed && revision === active.revision)
        commit(active, { [loadingKey]: false });
    }
  }

  return {
    ...(view.identity === identity ? view : emptyView(identity)),
    replaySource: {
      pluginId,
      symbol,
      duration,
      path: barsPath ?? `/bars?symbol=${encodeURIComponent(symbol)}`,
    },
    navigate,
    loadMore,
  };
}
