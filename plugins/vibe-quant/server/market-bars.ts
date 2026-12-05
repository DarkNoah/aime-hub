import { z } from 'zod';
import {
  BAR_JUMP_RADIUS,
  CHART_DURATIONS,
  type Engine,
  type Bar,
  type BarWindow,
} from '../shared.js';
import type { MarketStore } from './clickhouse.js';
import { ReadCache } from './read-cache.js';

type PageStore = Pick<MarketStore, 'bars'>;
const history = new WeakMap<
  PageStore,
  { pages: ReadCache<Bar[]>; windows: ReadCache<BarWindow> }
>();
function chartCache(store: PageStore) {
  let cache = history.get(store);
  if (!cache) {
    cache = {
      pages: new ReadCache(30000, 64),
      windows: new ReadCache(30000, 32),
    };
    history.set(store, cache);
  }
  return cache;
}
const timestamp = z.coerce.number().int().positive().safe().optional();
const barsQuery = (maxRows: number) =>
  z
    .object({
      duration: z.coerce
        .number()
        .refine((value) => CHART_DURATIONS.some((d) => d === value))
        .default(60),
      before: timestamp,
      after: timestamp,
      around: timestamp,
      limit: z.coerce.number().int().min(1).max(maxRows).default(1000),
    })
    .refine(
      (value) =>
        [value.before, value.after, value.around].filter((v) => v !== undefined)
          .length <= 1,
    );

export const marketBarsQuery = barsQuery(1000);
// A full Shanghai calendar day contains 1,440 continuously traded spot minutes.
export const spotMinuteQuery = barsQuery(1440);

/** Quotes and trade navigation read the same unbounded market history, one window/page at a time. */
export function readMarketBars(
  store: MarketStore,
  engine: Engine,
  symbol: string,
  query: z.infer<typeof marketBarsQuery>,
): Promise<Bar[] | BarWindow> {
  const { duration, before, after, around, limit } = query;
  return around === undefined
    ? store.bars(engine, symbol, duration, { before, after, limit })
    : store.barsAround(engine, symbol, duration, around);
}

function chartPage(
  store: PageStore,
  engine: Engine,
  symbol: string,
  duration: number,
  page: { before?: number; after?: number; limit: number },
) {
  const load = () => store.bars(engine, symbol, duration, page);
  const { before, after, limit } = page;
  const cutoff = Date.now() / 1000 - duration;
  if ((before ?? after ?? Infinity) >= cutoff) return load();
  return chartCache(store).pages.read(
    JSON.stringify([engine, symbol, duration, before, after, limit]),
    load,
    (rows) =>
      !!rows.length &&
      rows[rows.length - 1].time < cutoff &&
      (after === undefined || rows.length === limit),
  );
}

/** Keep the two newest candles fresh; the older prefix has a stable key across intrabar revisions. */
export async function latestChartBars(
  store: PageStore,
  engine: Engine,
  symbol: string,
  duration: number,
  limit: number,
) {
  const tail = await store.bars(engine, symbol, duration, {
    limit: Math.min(2, limit),
  });
  if (tail.length < 2 || limit <= 2) return tail;
  const older = await chartPage(store, engine, symbol, duration, {
    before: tail[0].time,
    limit: limit - tail.length,
  });
  return older.concat(tail);
}

export function readChartBars(
  store: MarketStore,
  engine: Engine,
  symbol: string,
  query: z.infer<typeof marketBarsQuery>,
): Promise<Bar[] | BarWindow> {
  const { duration, before, after, around, limit } = query;
  if (around === undefined) {
    return before === undefined && after === undefined
      ? latestChartBars(store, engine, symbol, duration, limit)
      : chartPage(store, engine, symbol, duration, { before, after, limit });
  }
  const load = () => store.barsAround(engine, symbol, duration, around);
  const cutoff = Date.now() / 1000 - duration;
  if (around + duration * (BAR_JUMP_RADIUS + 1) >= cutoff) return load();
  return chartCache(store).windows.read(
    JSON.stringify([engine, symbol, duration, around]),
    load,
    (result) =>
      !!result.bars.length && result.bars[result.bars.length - 1].time < cutoff,
  );
}
