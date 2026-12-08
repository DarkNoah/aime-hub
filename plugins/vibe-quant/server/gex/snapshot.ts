import {
  gexUnavailable,
  isBinanceAnalytics,
  type GexResult,
  type GexScope,
} from '../../gex.js';
import { indexOptionFamily } from '../../option-families.js';
import type { Engine, Instrument, Quote } from '../../shared.js';
import type { MarketStore } from '../clickhouse.js';
import { ClickHouseError } from '../clickhouse-client.js';
import { calculateGex, expiryClose, type OptionMark } from './calculation.js';

type Source = Pick<MarketStore, 'table' | 'rows' | 'bars' | 'minuteSnapshot'> &
  Partial<Pick<MarketStore, 'binanceIndicators'>>;
const localDay = (seconds: number) =>
  new Date((seconds + 8 * 3600) * 1000).toISOString().slice(0, 10);

async function fillFromMinuteTicks(
  store: Source,
  marks: OptionMark[],
  minute: number,
  signal: AbortSignal,
) {
  const missing = marks.filter(
    (mark) => mark.oi === null || mark.price === null,
  );
  if (!missing.length) return;
  try {
    const ticks = await store.rows<{
      symbol: string;
      oi: number | null;
      mid: number | null;
    }>(
      `SELECT symbol,
         argMaxIf(tuple(openInterest), (timeNs,tickId), openInterest >= 0).1 AS oi,
         argMaxIf(tuple((bid+ask)/2), (timeNs,tickId), bid > 0 AND ask >= bid).1 AS mid
       FROM ${store.table('ticks')} FINAL
       WHERE engine='tqsdk' AND tradingDay={day:Date}
         AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String},'Array(String)')))
         AND timeNs >= {startNs:UInt64} AND timeNs < {endNs:UInt64}
       GROUP BY symbol`,
      {
        day: localDay(minute),
        symbols: JSON.stringify(missing.map((m) => m.symbol)),
        startNs: String(BigInt(minute) * 1000000000n),
        endNs: String(BigInt(minute + 60) * 1000000000n),
      },
    );
    signal.throwIfAborted();
    const bySymbol = new Map(ticks.map((t) => [t.symbol, t]));
    for (const mark of missing) {
      const tick = bySymbol.get(mark.symbol);
      if (tick) {
        mark.oi ??= tick.oi;
        mark.price ??= tick.mid;
      }
    }
  } catch (error) {
    // Ticks are optional in older or SELECT-only market installations.
    if (!(error instanceof ClickHouseError && [60, 497].includes(error.code)))
      throw error;
  }
}

export async function readGex(
  store: Source,
  symbol: string,
  asOf: number,
  scope: GexScope,
  signal: AbortSignal,
  spotEngine: Engine = 'tqsdk',
): Promise<GexResult> {
  signal.throwIfAborted();
  if (isBinanceAnalytics(symbol))
    return (
      store.binanceIndicators?.exposure(symbol, asOf, scope) ?? {
        message: 'Binance 期权行情暂不可用。',
      }
    );
  const family = indexOptionFamily(symbol);
  if (!family) return { message: gexUnavailable };
  const { option, underlying, future } = family;
  if (asOf < 60) return { message: '所选时点缺少已结束的交易分钟。' };
  // KQ.m is the charted, unadjusted main price. Reading the same symbol's
  // historical bar preserves the basis across contract rolls.
  const [chart] = await store.bars(future ? 'tqsdk' : spotEngine, symbol, 60, {
    before: Math.floor(asOf) - 59,
    limit: 1,
    rebuildTicks: false,
  });
  signal.throwIfAborted();
  if (!chart || !(chart.close > 0) || asOf - chart.time > 86400)
    return { message: `所选时点缺少 ${symbol} 分钟行情。` };
  const minute = chart.time,
    end = minute + 60;
  const [spots, catalog] = await Promise.all([
    future ? store.minuteSnapshot(spotEngine, [underlying], minute) : [chart],
    store.rows<{ metadata: string }>(
      `SELECT metadata FROM ${store.table('quant_instruments')} FINAL
       WHERE engine='tqsdk' AND startsWith(symbol,{prefix:String})
       AND JSONExtractString(metadata,'expiryDay') BETWEEN {day:String} AND {until:String}
       ORDER BY symbol`,
      {
        prefix: 'CFFEX.' + option,
        day: localDay(end),
        until: localDay(end + 100 * 86400),
      },
    ),
  ]);
  signal.throwIfAborted();
  const spot = spots.find((s) => s.time === minute)?.close;
  if (!spot || !(spot > 0))
    return { message: `缺少与 ${symbol} 同一分钟的 ${underlying} 指数行情。` };
  const instruments = catalog
    .map((row) => JSON.parse(row.metadata) as Instrument)
    .filter(
      (i) =>
        i.kind === 'option' && i.expiryDay && expiryClose(i.expiryDay) > end,
    );
  const listed = [...new Set(instruments.map((i) => i.expiryDay!))].sort();
  const expiries =
    scope === 'next'
      ? listed.slice(1, 2)
      : listed.slice(0, scope === 'both' ? 2 : 1);
  if (!expiries.length || (scope === 'both' && expiries.length !== 2))
    return { message: `合约目录缺少所选时点的 ${option} 到期月份。` };
  const chain = instruments.filter((o) => expiries.includes(o.expiryDay!)),
    symbols = chain.map((o) => o.symbol);
  const [bars, quotes] = await Promise.all([
    store.minuteSnapshot('tqsdk', symbols, minute),
    store.rows<
      Partial<Pick<Quote, 'bid' | 'ask'>> & {
        symbol: string;
        mid?: number | null;
        openInterest: number | null;
      }
    >(
      `SELECT symbol,
         argMaxIf(tuple((bid + ask) / 2), time, bid > 0 AND ask >= bid).1 AS mid,
         argMaxIf(tuple(openInterest), time, openInterest >= 0).1 AS openInterest
       FROM ${store.table('quotes')} FINAL
       WHERE engine='tqsdk' AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String},'Array(String)')))
         AND time >= {from:Float64} AND time < {end:Float64}
       GROUP BY symbol`,
      {
        symbols: JSON.stringify(symbols),
        from: String(minute),
        end: String(end),
      },
    ),
  ]);
  signal.throwIfAborted();
  const byBar = new Map(bars.map((b) => [b.symbol, b])),
    byQuote = new Map(quotes.map((q) => [q.symbol, q]));
  const marks: OptionMark[] = chain.map((o) => {
    const bar = byBar.get(o.symbol),
      q = byQuote.get(o.symbol);
    const mid =
      q?.mid != null && Number.isFinite(q.mid) && q.mid > 0
        ? q.mid
        : q?.bid != null && q.ask != null && q.bid > 0 && q.ask >= q.bid
          ? (q.bid + q.ask) / 2
          : null;
    // A carried candle with zero trade volume cannot price an option.
    const price = mid ?? (bar && bar.volume > 0 ? bar.close : null);
    return {
      symbol: o.symbol,
      strike: o.strike ?? 0,
      right: o.optionRight!,
      expiry: o.expiryDay!,
      multiplier: o.volumeMultiple ?? 0,
      price,
      oi: bar?.openInterest ?? q?.openInterest ?? null,
    };
  });
  const valid = marks.filter(
    (m) => m.strike > 0 && (m.right === 'C' || m.right === 'P'),
  );
  await fillFromMinuteTicks(store, valid, minute, signal);
  const snapshot = calculateGex(valid, expiries, end, spot, chart.close);
  snapshot.contracts = chain.length;
  return { snapshot };
}
