import { z } from 'zod';
import {
  basisProduct,
  basisWarmupStart,
  defaultBasisWindows,
  rollingBasis,
} from '../rolling-basis.js';
import {
  continuousFamily,
  isNearIndex,
  type Bar,
  type Engine,
  type Instrument,
  type Quote,
} from '../shared.js';
import type { MarketStore } from './clickhouse.js';
import { nearIndexResolver, type CalendarLoader } from './near-index.js';
import { dateAt } from './trades/types.js';
import { symbolSchema } from './symbols.js';
import { attachBasisPreviousClose } from './basis-previous-close.js';

export const basisQuery = z
  .object({
    symbol: symbolSchema,
    from: z.coerce.number().int().positive().safe(),
    to: z.coerce.number().int().positive().safe(),
    minutes: z.coerce.number().int().min(1).max(240),
    windows: z
      .string()
      .max(11)
      .transform((s) => s.split(',').map(Number))
      .pipe(z.array(z.number().int().min(1).max(240)).length(3))
      .optional(),
    previousClose: z.enum(['0', '1']).optional(),
    live: z.enum(['1', '0']).default('0'),
  })
  .refine(
    (q) =>
      q.from % 60 === 0 &&
      q.to % 60 === 0 &&
      q.to >= q.from &&
      q.to - q.from < 86400,
  );

export async function readRollingBasis(
  store: MarketStore,
  engine: Engine,
  instrument: Instrument,
  spot: string,
  query: z.infer<typeof basisQuery>,
  signal: AbortSignal,
  now = Date.now() / 1000,
  spotEngine = engine,
  calendar?: CalendarLoader,
) {
  const { symbol, minutes, from, to } = query;
  const current = Math.floor(now / 60) * 60;
  const windows = query.windows ?? defaultBasisWindows;
  const lower = basisWarmupStart(
    symbol,
    from,
    Math.max(minutes, ...windows, 14) + 2,
  );
  const upper = Math.min(to, current - 60);
  const near = isNearIndex(symbol);
  const main = !near && !!continuousFamily(symbol);
  const product = basisProduct(symbol);
  const validContract = (s: string) =>
    !!s && !continuousFamily(s) && basisProduct(s) === product;
  const read = (s: string) =>
    upper < lower
      ? Promise.resolve([] as Bar[])
      : store.bars(s === spot ? spotEngine : engine, s, 60, {
          after: lower - 1,
          before: upper + 1,
          limit: Math.ceil((upper - lower) / 60) + 1,
          rebuildTicks: false,
        });
  const [storedSpots, spans, direct, resolveNear] = await Promise.all([
    read(spot),
    main && upper >= lower
      ? store.contractChanges(engine, symbol, lower, upper + 60)
      : [],
    main ? [] : read(symbol),
    near
      ? nearIndexResolver(symbol, instrument.underlying, signal, now, calendar)
      : undefined,
  ]);
  signal.throwIfAborted();
  const spots: Pick<Bar, 'time' | 'close' | 'high' | 'low'>[] = [
    ...storedSpots,
  ];
  const fromTdx = new Set<number>();
  if (resolveNear && store.nearIndexSpot) {
    const available = new Set(storedSpots.map((s) => s.time));
    const today = dateAt(now);
    const missing = new Set(
      direct.filter((b) => !available.has(b.time)).map((b) => dateAt(b.time)),
    );
    for (const date of missing) {
      if (date >= today || !resolveNear(date)) continue;
      const closes = await store.nearIndexSpot.read(spot, date, signal);
      for (const [time, close] of closes ?? []) {
        if (time < lower || time > upper || available.has(time)) continue;
        spots.push({ time, close, high: close, low: close });
        fromTdx.add(time);
      }
    }
    if (fromTdx.size) spots.sort((a, b) => a.time - b.time);
  }
  // Main contracts require observed changes. Near contracts roll by trading date.
  const contracts = new Map<string, Map<number, Bar>>();
  const indexBars = (rows: Bar[]) =>
    new Map(rows.map((row) => [row.time, row]));
  const directBars = indexBars(direct);
  if (main || resolveNear) {
    const underlying = resolveNear
      ? spots.map((row) => resolveNear(dateAt(row.time)))
      : spans.map((s) => s.underlying);
    const names = [
      ...new Set(
        underlying.filter((s): s is string => !!s && validContract(s)),
      ),
    ];
    await Promise.all(
      names.map(async (s) => contracts.set(s, indexBars(await read(s)))),
    );
  } else contracts.set(symbol, directBars);
  const pairs: Parameters<typeof rollingBasis>[0] = [];
  let active = -1;
  for (const row of spots) {
    while (active + 1 < spans.length && spans[active + 1].time <= row.time)
      active++;
    const contract = resolveNear
      ? resolveNear(dateAt(row.time))
      : main
        ? spans[active]?.underlying
        : symbol;
    // A minute containing a roll cannot be attributed to either contract.
    if (!contract || (main && spans[active + 1]?.time < row.time + 60))
      continue;
    // Backfilled NEAR candles retain the dated contract's unadjusted prices.
    const future =
      contracts.get(contract)?.get(row.time)?.close ??
      (resolveNear ? directBars.get(row.time)?.close : undefined);
    if (future === undefined || !Number.isFinite(future) || !(row.close > 0))
      continue;
    pairs.push({
      contract,
      contractRun: active,
      time: row.time,
      future,
      spot: row.close,
      high: row.high,
      low: row.low,
      spotCloseOnly: fromTdx.has(row.time),
    });
  }
  if (query.live === '1' && to === current) {
    signal.throwIfAborted();
    const quotes =
      spotEngine === engine
        ? await store.quotes(engine, [symbol, spot])
        : (
            await Promise.all([
              store.quotes(engine, [symbol]),
              store.quotes(spotEngine, [spot]),
            ])
          ).flat();
    const source = quotes.find((q) => q.symbol === symbol);
    const cash = quotes.find((q) => q.symbol === spot);
    const contract = resolveNear
      ? resolveNear(dateAt(current))
      : main
        ? source?.underlying
        : symbol;
    const fresh = (q?: Quote): q is Quote & { last: number } =>
      !!q &&
      q.last != null &&
      Number.isFinite(q.last) &&
      q.time >= current &&
      q.time <= now &&
      now - q.time <= 15;
    if (
      contract &&
      validContract(contract) &&
      (!main || fresh(source)) &&
      (!resolveNear ||
        !fresh(source) ||
        !source.underlying ||
        source.underlying === contract) &&
      fresh(cash) &&
      cash.last > 0
    ) {
      const actual =
        main || resolveNear
          ? (await store.quotes(engine, [contract]))[0]
          : source;
      const future =
        resolveNear && !fresh(actual) && source?.underlying === contract
          ? source
          : actual;
      if (fresh(future) && Math.abs(future.time - cash.time) <= 5) {
        pairs.push({
          time: current,
          contract,
          // The live query includes historical mapping changes up to the minute open.
          contractRun: spans.length - 1,
          future: future.last,
          spot: cash.last,
          high: cash.last,
          low: cash.last,
          provisional: true,
        });
      }
    }
  }
  const points = rollingBasis(
    pairs,
    minutes,
    instrument.priceTick,
    windows,
  ).filter((p) => p.time >= from);
  if (query.previousClose === '1')
    await attachBasisPreviousClose(
      points,
      store,
      engine,
      spot,
      signal,
      calendar,
      spotEngine,
      resolveNear ? { symbol, contract: resolveNear } : undefined,
    );
  return points;
}
