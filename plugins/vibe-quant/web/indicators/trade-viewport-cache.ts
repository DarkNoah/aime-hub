export interface TradeInterval {
  start: number;
  end: number;
}

interface CachedInterval<T> {
  checkedEnd: number;
  checkedAt: number;
  retry: boolean;
  liveWhenRead: boolean;
  value?: T;
  valueEnd?: number;
  warnings: string[];
}

interface BatchResult<T> {
  values: Map<number, T>;
  warnings: string[];
}

const REFRESH = 30_000;

/** One chart/source/settings combination. A pan changes demand, not ownership
 * of an overlapping read. Disconnected requests can never publish late data. */
export class TradeViewportCache<T> {
  private entries = new Map<number, CachedInterval<T>>();
  private wanted: readonly TradeInterval[] = [];
  private active?: { starts: Set<number>; controller: AbortController };
  private timer?: ReturnType<typeof setTimeout>;
  private revision = 0;
  private historical = false;
  private listeners = new Set<() => void>();

  constructor(
    private readonly capacity: number,
    private readonly batch: (missing: TradeInterval[]) => TradeInterval[],
    private readonly read: (
      batch: TradeInterval[],
      signal: AbortSignal,
    ) => Promise<BatchResult<T>>,
    private readonly errorMessage: string,
    private readonly clearMissing = false,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  version = () => this.revision;

  setViewport(intervals: readonly TradeInterval[], historical: boolean) {
    // New quote objects with identical bar boundaries must not restart a read.
    if (
      historical === this.historical &&
      this.wanted.length === intervals.length &&
      intervals.every(
        (r, i) =>
          r.start === this.wanted[i].start && r.end === this.wanted[i].end,
      )
    )
      return;
    this.historical = historical;
    this.wanted = intervals;
    // Touch visible entries so a pan away and back reuses recent history.
    for (const { start } of intervals) {
      const entry = this.entries.get(start);
      if (entry) {
        this.entries.delete(start);
        this.entries.set(start, entry);
      }
    }
    this.trim();
    const active = this.active;
    if (active && !intervals.some((r) => active.starts.has(r.start)))
      this.cancelRead();
    this.schedule(150);
  }

  view(intervals: readonly TradeInterval[]) {
    const values: T[] = [];
    const warnings = new Set<string>();
    let pending = false;
    for (const { start, end } of intervals) {
      const entry = this.entries.get(start);
      // A growing live/replay interval may keep its earlier snapshot. A replay
      // rewind must never display data beyond the requested end.
      if (entry?.value !== undefined && entry.valueEnd! <= end)
        values.push(entry.value);
      if (entry?.checkedEnd === end) {
        for (const warning of entry.warnings) warnings.add(warning);
      } else pending = true;
    }
    return { values, warnings: [...warnings], pending };
  }

  stop() {
    this.wanted = [];
    clearTimeout(this.timer);
    this.cancelRead();
  }

  private trim() {
    const limit = Math.max(this.capacity, this.wanted.length);
    if (this.entries.size <= limit) return;
    const visible = new Set(this.wanted.map((r) => r.start));
    for (const time of this.entries.keys()) {
      if (this.entries.size <= limit) break;
      if (!visible.has(time)) this.entries.delete(time);
    }
  }

  private cancelRead() {
    this.active?.controller.abort();
    this.active = undefined;
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    if (!this.active && this.wanted.length && Number.isFinite(delay))
      this.timer = setTimeout(() => void this.load(), delay);
  }

  private async load() {
    const now = Date.now();
    let next = Infinity;
    const missing = this.wanted.filter(({ start, end }) => {
      const entry = this.entries.get(start);
      if (!entry || entry.checkedEnd !== end) return true;
      // Refresh an open candle and allow a final source refresh after close.
      const live = !this.historical && entry.liveWhenRead;
      let expires = Infinity;
      if (live) expires = entry.checkedAt + REFRESH;
      else if (entry.retry) expires = entry.checkedAt + 5 * 60_000;
      if (expires <= now) return true;
      next = Math.min(next, expires);
      return false;
    });
    if (!missing.length) {
      this.schedule(next - now);
      return;
    }
    const ranges = this.batch(missing);
    const controller = new AbortController();
    this.active = { starts: new Set(ranges.map((r) => r.start)), controller };
    let result: BatchResult<T>;
    try {
      result = await this.read(ranges, controller.signal);
    } catch {
      result = { values: new Map(), warnings: [this.errorMessage] };
    }
    if (controller.signal.aborted) return;
    const checked = Date.now();
    for (const { start, end } of ranges) {
      const value = result.values.get(start);
      const old = this.entries.get(start);
      const incomplete = value === undefined && result.warnings.length > 0;
      this.entries.delete(start);
      this.entries.set(start, {
        checkedEnd: end,
        checkedAt: checked,
        liveWhenRead: end * 1000 >= now - REFRESH,
        retry: value === undefined,
        value:
          value ?? (incomplete && !this.clearMissing ? old?.value : undefined),
        valueEnd: value !== undefined ? end : old?.valueEnd,
        warnings: result.warnings,
      });
    }
    this.trim();
    this.active = undefined;
    this.revision++;
    for (const listener of this.listeners) listener();
    this.schedule(0);
  }
}
