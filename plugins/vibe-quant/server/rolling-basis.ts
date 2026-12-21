import { z } from 'zod';
import {
  basisProduct,
  basisWarmupStart,
  defaultBasisWindows,
  rollingBasis,
} from '../rolling-basis.js';
import {
  continuousFamily,
  type Bar,
  type Engine,
  type Instrument,
  type Quote,
} from '../shared.js';
import type { MarketStore } from './clickhouse.js';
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
  const main = !!continuousFamily(symbol);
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
  const [spots, spans, direct] = await Promise.all([
    read(spot),
    main && upper >= lower
      ? store.contractChanges(engine, symbol, lower, upper + 60)
      : [],
    main ? [] : read(symbol),
  ]);
  signal.throwIfAborted();
  // Only observations available by that minute can select its actual contract.
  const contracts = new Map<string, Map<number, Bar>>();
  const indexBars = (rows: Bar[]) =>
    new Map(rows.map((row) => [row.time, row]));
  if (main) {
    const names = [
      ...new Set(spans.map((s) => s.underlying).filter(validContract)),
    ];
    await Promise.all(
      names.map(async (s) => contracts.set(s, indexBars(await read(s)))),
    );
  } else contracts.set(symbol, indexBars(direct));
  const pairs: Parameters<typeof rollingBasis>[0] = [];
  let active = -1;
  for (const row of spots) {
    while (active + 1 < spans.length && spans[active + 1].time <= row.time)
      active++;
    const contract = main ? spans[active]?.underlying : symbol;
    // A minute containing a roll cannot be attributed to either contract.
    if (!contract || (main && spans[active + 1]?.time < row.time + 60))
      continue;
    const future = contracts.get(contract)?.get(row.time)?.close;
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
    const contract = main ? source?.underlying : symbol;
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
      fresh(cash) &&
      cash.last > 0
    ) {
      const future = main
        ? (await store.quotes(engine, [contract]))[0]
        : source;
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
      undefined,
      spotEngine,
    );
  return points;
}
