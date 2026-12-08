import { z } from 'zod';
import {
  atmIvScopes,
  gexUnavailable,
  isBinanceAnalytics,
  type AtmIvPoint,
  type AtmIvScope,
  type AtmIvSeries,
} from '../../gex.js';
import { indexOptionFamily } from '../../option-families.js';
import { replayBarEnd } from '../../replay-types.js';
import type { Engine, Instrument } from '../../shared.js';
import type { MarketStore } from '../clickhouse.js';
import {
  calculateAtmIv,
  expiryClose,
  type OptionMark,
} from './calculation.js';

type Source = Pick<MarketStore, 'table' | 'rows'> &
  Partial<Pick<MarketStore, 'localMinutes' | 'binanceIndicators'>>;

const localDay = (seconds: number) =>
  new Date((seconds + 8 * 3600) * 1000).toISOString().slice(0, 10);

export const atmIvQuery = z
  .object({
    starts: z
      .array(z.coerce.number().int().positive().max(4_102_444_800))
      .min(1)
      .max(400),
    ends: z
      .array(z.coerce.number().int().positive().max(4_102_444_800))
      .min(1)
      .max(400)
      .optional(),
    duration: z.coerce.number().int().positive(),
    scope: z.enum(atmIvScopes).default('near'),
    asOf: z.coerce.number().int().positive().max(4_102_444_800).optional(),
  })
  .refine((q) => !q.ends || q.ends.length === q.starts.length);

export type AtmIvQuery = z.infer<typeof atmIvQuery>;

function mergeMinuteRanges(minutes: number[], maxGap: number) {
  const ranges: [number, number][] = [];
  for (const minute of minutes) {
    const prev = ranges.at(-1);
    if (prev && minute - (prev[1] - 60) <= maxGap) prev[1] = minute + 60;
    else ranges.push([minute, minute + 60]);
  }
  return ranges;
}

function selectContracts(
  instruments: Instrument[],
  minSpot: number,
  maxSpot: number,
) {
  const strikes = [...new Set(instruments.map((o) => o.strike!))].sort(
    (a, b) => a - b,
  );
  if (strikes.length <= 32) return instruments;
  let lo = 0;
  for (let i = 0; i < strikes.length; i++) {
    if (strikes[i] <= minSpot) lo = i;
  }
  let hi = strikes.length - 1;
  for (let i = strikes.length - 1; i >= 0; i--) {
    if (strikes[i] >= maxSpot) hi = i;
  }
  const keep = new Set(
    strikes.slice(
      Math.max(0, lo - 8),
      Math.min(strikes.length, hi + 9),
    ),
  );
  return instruments.filter((o) => keep.has(o.strike!));
}

export async function readAtmIvSeries(
  store: Source,
  symbol: string,
  query: AtmIvQuery,
  signal: AbortSignal,
  spotEngine: Engine = 'tqsdk',
): Promise<AtmIvSeries> {
  signal.throwIfAborted();
  const cutoff = Math.floor(
    Math.min(query.asOf ?? Date.now() / 1000, Date.now() / 1000),
  );
  const pairs = query.starts
    .map((start, i) => ({ start, end: query.ends?.[i] }))
    .sort((a, b) => a.start - b.start);
  const bars: { start: number; limit: number }[] = [];
  for (const item of pairs) {
    const prev = bars.at(-1);
    if (prev && prev.start === item.start) {
      if (item.end !== undefined)
        prev.limit = Math.min(prev.limit, item.end);
      continue;
    }
    bars.push({
      start: item.start,
      limit: Math.min(
        replayBarEnd(item.start, query.duration),
        item.end ?? Infinity,
        cutoff,
      ),
    });
  }
  for (let i = 0; i < bars.length - 1; i++) {
    bars[i].limit = Math.min(bars[i].limit, bars[i + 1].start);
  }
  if (!bars.length) return { points: [] };

  if (isBinanceAnalytics(symbol)) {
    return (
      store.binanceIndicators?.atmIvSeries(
        symbol,
        bars.map((b) => b.start),
        query.duration,
        query.scope,
        cutoff,
        bars.map((b) => b.limit),
      ) ?? { points: [], message: 'Binance 期权行情暂不可用。' }
    );
  }

  const family = indexOptionFamily(symbol);
  if (!family) return { points: [], message: gexUnavailable };

  const completed = bars
    .map((b) => ({
      start: b.start,
      minuteLimit: Math.floor(b.limit / 60) * 60,
    }))
    .filter((b) => b.minuteLimit > b.start);
  if (!completed.length) return { points: [] };

  const starts = completed.map((b) => b.start);
  const ends = completed.map((b) => b.minuteLimit);
  const first = starts[0],
    last = Math.max(...ends);

  const spotRows = await store.rows<{
    barTime: number;
    minute: number;
    spot: number;
  }>(
    `WITH JSONExtract({starts:String}, 'Array(UInt64)') AS starts,
          JSONExtract({ends:String}, 'Array(UInt64)') AS ends,
          arrayLastIndex(x -> x <= time, starts) AS idx
     SELECT toFloat64(starts[idx]) AS barTime,
            toFloat64(argMax(time, time)) AS minute,
            argMax(close, time) AS spot
     FROM ${store.table('bars')} FINAL
     WHERE engine = {engine:String} AND symbol = {symbol:String} AND duration = 60
       AND time >= {first:UInt64} AND time < {last:UInt64}
       AND idx > 0 AND time < ends[idx] AND close > 0
     GROUP BY barTime`,
    {
      engine: spotEngine,
      symbol: family.underlying,
      starts: JSON.stringify(starts),
      ends: JSON.stringify(ends),
      first: String(first),
      last: String(last),
    },
  );
  signal.throwIfAborted();

  const targetByBar = new Map<
    number,
    { barTime: number; minute: number; spot: number }
  >();
  for (const row of spotRows) {
    if (row.spot > 0 && Number.isFinite(row.spot))
      targetByBar.set(row.barTime, row);
  }
  for (const local of store.localMinutes?.(
    spotEngine,
    [family.underlying],
    first,
    last,
  ) ?? []) {
    if (!(local.close > 0) || !Number.isFinite(local.close)) continue;
    let i = starts.length - 1;
    while (i >= 0 && starts[i] > local.time) i--;
    if (i < 0 || local.time >= ends[i]) continue;
    const barTime = starts[i];
    const prev = targetByBar.get(barTime);
    if (!prev || local.time >= prev.minute) {
      targetByBar.set(barTime, { barTime, minute: local.time, spot: local.close });
    }
  }

  const targets = [...targetByBar.values()].sort(
    (a, b) => a.barTime - b.barTime,
  );
  if (!targets.length) return { points: [] };

  const minEnd = targets[0].minute + 60;
  const maxEnd = targets.at(-1)!.minute + 60;
  const catalog = await store.rows<{ metadata: string }>(
    `SELECT metadata FROM ${store.table('quant_instruments')} FINAL
     WHERE engine='tqsdk' AND startsWith(symbol,{prefix:String})
       AND JSONExtractString(metadata,'expiryDay') BETWEEN {day:String} AND {until:String}
     ORDER BY symbol`,
    {
      prefix: 'CFFEX.' + family.option,
      day: localDay(minEnd),
      until: localDay(maxEnd + 100 * 86400),
    },
  );
  signal.throwIfAborted();

  const byExpiry = new Map<string, Instrument[]>();
  for (const row of catalog) {
    const inst = JSON.parse(row.metadata) as Instrument;
    if (
      inst.kind !== 'option' ||
      !inst.expiryDay ||
      !(inst.strike && inst.strike > 0) ||
      (inst.optionRight !== 'C' && inst.optionRight !== 'P')
    )
      continue;
    const list = byExpiry.get(inst.expiryDay);
    if (list) list.push(inst);
    else byExpiry.set(inst.expiryDay, [inst]);
  }
  const listed = [...byExpiry.keys()].sort();
  if (!listed.length) return { points: [] };

  const expirySpots = new Map<string, { min: number; max: number }>();
  const resolved: {
    barTime: number;
    minute: number;
    spot: number;
    expiry: string;
  }[] = [];
  for (const target of targets) {
    const end = target.minute + 60;
    const active = listed.filter((day) => expiryClose(day) > end);
    const expiry = query.scope === 'next' ? active[1] : active[0];
    if (!expiry) continue;
    resolved.push({ ...target, expiry });
    const span = expirySpots.get(expiry);
    if (span) {
      span.min = Math.min(span.min, target.spot);
      span.max = Math.max(span.max, target.spot);
    } else {
      expirySpots.set(expiry, { min: target.spot, max: target.spot });
    }
  }
  if (!resolved.length) return { points: [] };

  const contractsByExpiry = new Map<string, Instrument[]>();
  const symbolSet = new Set<string>();
  for (const [expiry, span] of expirySpots) {
    const chosen = selectContracts(byExpiry.get(expiry)!, span.min, span.max);
    contractsByExpiry.set(expiry, chosen);
    for (const o of chosen) symbolSet.add(o.symbol);
  }
  const symbols = [...symbolSet];
  if (!symbols.length) return { points: [] };

  const minutes = [...new Set(resolved.map((t) => t.minute))].sort(
    (a, b) => a - b,
  );
  const minuteSet = new Set(minutes);
  const minMinute = minutes[0],
    maxMinute = minutes.at(-1)!;
  const symbolsJson = JSON.stringify(symbols);
  const minutesJson = JSON.stringify(minutes);

  const quoteRanges = mergeMinuteRanges(
    minutes,
    query.duration <= 900 ? 1800 : 60,
  );
  const quoteChunks: [number, number][][] = [];
  for (let i = 0; i < quoteRanges.length; i += 8) {
    quoteChunks.push(quoteRanges.slice(i, i + 8));
  }

  const [barRows, ...quoteChunkRows] = await Promise.all([
    store.rows<{ symbol: string; minute: number; close: number }>(
      `SELECT symbol, toFloat64(time) AS minute, close
       FROM ${store.table('bars')} FINAL
       WHERE engine = 'tqsdk' AND duration = 60
         AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)')))
         AND time IN (SELECT arrayJoin(JSONExtract({minutes:String}, 'Array(UInt64)')))
         AND volume > 0`,
      { symbols: symbolsJson, minutes: minutesJson },
    ),
    ...quoteChunks.map((chunk) => {
      const params: Record<string, string> = {
        symbols: symbolsJson,
        minutes: minutesJson,
      };
      const timeFilter = chunk
        .map(([from, to], idx) => {
          params[`f${idx}`] = String(from);
          params[`t${idx}`] = String(to);
          return `(time >= {f${idx}:Float64} AND time < {t${idx}:Float64})`;
        })
        .join(' OR ');
      return store.rows<{ symbol: string; minute: number; mid: number }>(
        `SELECT symbol,
                toFloat64(intDiv(toUInt64(time), 60) * 60) AS minute,
                argMax((bid + ask) / 2, time) AS mid
         FROM ${store.table('quotes')} FINAL
         WHERE engine = 'tqsdk'
           AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)')))
           AND (${timeFilter})
           AND bid > 0 AND ask >= bid
           AND intDiv(toUInt64(time), 60) * 60 IN (SELECT arrayJoin(JSONExtract({minutes:String}, 'Array(UInt64)')))
         GROUP BY symbol, minute`,
        params,
      );
    }),
  ]);
  signal.throwIfAborted();

  const priceByMinute = new Map<number, Map<string, number>>();
  const putPrice = (minute: number, sym: string, price: number) => {
    if (!(price > 0) || !Number.isFinite(price)) return;
    let map = priceByMinute.get(minute);
    if (!map) priceByMinute.set(minute, (map = new Map()));
    map.set(sym, price);
  };
  for (const row of barRows) putPrice(row.minute, row.symbol, row.close);
  for (const local of store.localMinutes?.(
    'tqsdk',
    symbols,
    minMinute,
    maxMinute + 1,
  ) ?? []) {
    if (minuteSet.has(local.time) && local.volume > 0)
      putPrice(local.time, local.symbol, local.close);
  }
  // Quotes mid overrides traded bar close, matching readGex.
  for (const chunk of quoteChunkRows) {
    for (const row of chunk) putPrice(row.minute, row.symbol, row.mid);
  }

  const points: AtmIvPoint[] = [];
  for (const target of resolved) {
    const prices = priceByMinute.get(target.minute);
    if (!prices?.size) continue;
    const contracts = contractsByExpiry.get(target.expiry)!;
    const marks: OptionMark[] = [];
    for (const o of contracts) {
      const price = prices.get(o.symbol);
      if (price === undefined) continue;
      marks.push({
        symbol: o.symbol,
        strike: o.strike!,
        right: o.optionRight!,
        expiry: o.expiryDay!,
        multiplier: o.volumeMultiple ?? 0,
        price,
        oi: null,
      });
    }
    if (marks.length < 2) continue;
    const iv = calculateAtmIv(
      marks,
      target.expiry,
      target.minute + 60,
      target.spot,
      'mo',
    );
    if (iv !== null) {
      points.push({ time: target.barTime, iv, expiry: target.expiry });
    }
  }
  return { points };
}
