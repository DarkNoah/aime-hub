import type { Bar, Engine } from '../shared.js';
import {
  aggregateBars,
  derivedPeriod,
  nextPeriodStart,
  periodStart,
} from './bar-periods.js';
import { latestChartBars } from './market-bars.js';
import type { MarketStore } from './clickhouse.js';

type Sink = { receive(rows: Bar[]): void; close(): void };

/** Scoped to one collector. A listener is installed before reading its pending batch or history. */
export class BarFeed {
  private listeners = new Map<string, Set<Sink>>();

  listen(symbol: string, sink: Sink) {
    let group = this.listeners.get(symbol);
    if (!group) this.listeners.set(symbol, (group = new Set()));
    group.add(sink);
    return () => {
      group.delete(sink);
      if (!group.size) this.listeners.delete(symbol);
    };
  }

  publish(bars: Bar[], sourceEventAtMs?: number) {
    if (!this.listeners.size || !bars.length) return;
    const groups = new Map<string, Bar[]>();
    for (const bar of bars) {
      if (!this.listeners.has(bar.symbol)) continue;
      const row =
        sourceEventAtMs === undefined ? bar : { ...bar, sourceEventAtMs };
      const group = groups.get(bar.symbol);
      if (group) group.push(row);
      else groups.set(bar.symbol, [row]);
    }
    for (const [symbol, rows] of groups)
      for (const sink of this.listeners.get(symbol) ?? []) {
        try {
          sink.receive(rows);
        } catch {
          sink.close();
        }
      }
  }

  close() {
    for (const group of this.listeners.values())
      for (const sink of group) sink.close();
    this.listeners.clear();
  }
}

type Reader = Pick<MarketStore, 'bars'>;

/** Replace source candles by start time so repeated intrabar volume is never added twice. */
class PeriodUpdates {
  readonly source: number;
  private buckets = new Map<number, Map<number, Bar>>();
  private latest?: number;

  constructor(
    private duration: number,
    private engine: Engine,
    private symbol: string,
    private store: Reader,
    private pending: () => Bar[],
  ) {
    this.source =
      derivedPeriod(duration, undefined, engine)?.source ?? duration;
  }

  async warm(last?: Bar) {
    if (this.source === this.duration || !last) return;
    this.latest = last.time;
    await this.bucket(last.time);
  }

  private async bucket(start: number) {
    let bucket = this.buckets.get(start);
    if (bucket) return bucket;
    const end = nextPeriodStart(start, this.duration, this.symbol);
    // Only the first/corrected bucket needs a seed. Later buckets start on this connection.
    const saved =
      this.latest !== undefined && start <= this.latest
        ? await this.store.bars(this.engine, this.symbol, this.source, {
            after: start - 1,
            before: end,
            limit: Math.ceil((end - start) / this.source),
            rebuildTicks: false,
          })
        : [];
    bucket = new Map(saved.map((row) => [row.time, row]));
    if (this.latest !== undefined && start <= this.latest)
      for (const row of this.pending())
        if (row.duration === this.source && row.time >= start && row.time < end)
          bucket.set(row.time, row);
    this.buckets.set(start, bucket);
    if (this.buckets.size > 4)
      this.buckets.delete(this.buckets.keys().next().value!);
    return bucket;
  }

  async apply(rows: Bar[]) {
    if (this.source === this.duration) return rows;
    const changed = new Map<number, Bar[]>();
    for (const row of rows) {
      const start = periodStart(row.time, this.duration, this.symbol);
      const group = changed.get(start);
      if (group) group.push(row);
      else changed.set(start, [row]);
    }
    const result: Bar[] = [];
    for (const [start, group] of changed) {
      // A complete historical backfill already contains every native bar in this bucket.
      const end = nextPeriodStart(start, this.duration, this.symbol);
      const complete = group.length === (end - start) / this.source;
      const bucket = complete
        ? new Map<number, Bar>()
        : await this.bucket(start);
      if (complete) {
        this.buckets.set(start, bucket);
        if (this.buckets.size > 4)
          this.buckets.delete(this.buckets.keys().next().value!);
      }
      for (const row of group) bucket.set(row.time, row);
      const sorted = [...bucket.values()].sort((a, b) => a.time - b.time);
      result.push(...aggregateBars(sorted, this.duration));
      this.latest = Math.max(this.latest ?? start, start);
    }
    return result;
  }
}

export function streamBars(options: {
  engine: Engine;
  symbol: string;
  duration: number;
  limit: number;
  daily: boolean;
  store: Reader;
  feed: BarFeed;
  pending: () => Bar[];
  signal: AbortSignal;
  check: () => Promise<void>;
}) {
  const { engine, symbol, duration, limit, daily, store, feed, signal } =
    options;
  const periods = new PeriodUpdates(
    duration,
    engine,
    symbol,
    store,
    options.pending,
  );
  const encoder = new TextEncoder();
  let close = () => {};
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let closed = false,
          ready = false,
          draining = false,
          checking = false;
        let preview = true;
        let floor = 0;
        let queued = new Map<number, Bar>();
        const dailyBars = new Map<number, Bar>();
        const send = (event: string, value: unknown) => {
          if (closed) return;
          if ((controller.desiredSize ?? 0) <= 0) return close();
          controller.enqueue(
            encoder.encode(
              'event: ' + event + '\ndata: ' + JSON.stringify(value) + '\n\n',
            ),
          );
        };
        async function takeUpdates() {
          const bars = queued;
          queued = new Map();
          const days = [...dailyBars.values()];
          dailyBars.clear();
          const updates = [...bars.values()].filter((b) => b.time >= floor);
          return { bars: await periods.apply(updates), daily: days };
        }
        async function drain() {
          if (!ready || draining || closed) return;
          draining = true;
          try {
            while (!closed && (queued.size || dailyBars.size))
              send('bars', await takeUpdates());
          } catch {
            close();
          } finally {
            draining = false;
          }
        }
        const receive = (rows: Bar[], arriving = true) => {
          let latest: Bar | undefined;
          for (const row of rows) {
            if (row.duration === periods.source && row.time >= floor) {
              queued.set(row.time, row);
              if (!latest || row.time >= latest.time) latest = row;
            }
            if (daily && row.duration === 86400) dailyBars.set(row.time, row);
          }
          if (queued.size + dailyBars.size > 20000) return close();
          // Native candles can paint while a cold historical query is still running.
          // Keep the same rows queued to overlay on the subsequent snapshot.
          if (arriving && preview && periods.source === duration && latest)
            send('bars', { bars: [latest], daily: [] });
          void drain();
        };
        const remove = feed.listen(symbol, { receive, close: () => close() });
        const heartbeat = setInterval(async () => {
          if (checking || closed) return;
          checking = true;
          try {
            await options.check();
            send('heartbeat', {});
          } catch {
            close();
          } finally {
            checking = false;
          }
        }, 15000);
        close = () => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          remove();
          signal.removeEventListener('abort', close);
          queued.clear();
          dailyBars.clear();
          if (!cancelled) controller.close();
        };
        signal.addEventListener('abort', close, { once: true });
        if (signal.aborted) return close();
        receive(options.pending(), false);
        // Flush the headers immediately. Snapshot reads may finish after collector events arrive.
        send('connected', {});
        void Promise.all([
          latestChartBars(store, engine, symbol, duration, limit),
          daily
            ? store.bars(engine, symbol, 86400, { limit: 2 })
            : Promise.resolve([]),
        ])
          .then(async ([bars, days]) => {
            if (closed) return;
            floor = bars.length === limit ? bars[0].time : 0;
            await periods.warm(bars.at(-1));
            if (closed) return;
            preview = false;
            const pending = await takeUpdates();
            const merged = (history: Bar[], incoming: Bar[], count: number) => {
              const rows = new Map(history.map((row) => [row.time, row]));
              for (const row of incoming) rows.set(row.time, row);
              return [...rows.values()]
                .sort((a, b) => a.time - b.time)
                .slice(-count);
            };
            send('snapshot', {
              bars: merged(bars, pending.bars, limit),
              daily: merged(days, pending.daily, 2),
            });
            ready = true;
            await drain();
          })
          .catch(close);
      },
      cancel() {
        cancelled = true;
        close();
      },
    },
    { highWaterMark: 16 },
  );
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
