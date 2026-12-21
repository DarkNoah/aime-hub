import { CryptoFactorData } from './factors/crypto-data.js';
import { PerpetualMinutes } from './binance/perpetual-minutes.js';
import { demoTransport } from './paper-trading/binance-demo.js';
import {
  BAR_JUMP_RADIUS,
  type BarWindow,
  type Bar,
  type Engine,
  type OrderBook,
  type Quote,
  type Tick,
} from '../shared.js';
import type { QuantConfig } from './config.js';
import { NearIndexSpotHistory } from './near-index-spot.js';
import { ReadCache } from './read-cache.js';
import {
  BinanceIndicators,
  optionChainColumns,
  tradeMinuteColumns,
  type OptionChain,
  type TradeMinute,
} from './binance/indicators.js';
import { LiveMarket } from './live-market.js';
import { readContractSpans } from './contract-spans.js';
import { symbolsWithBars } from './symbols.js';
import { ClickHouseClient, timeSql } from './clickhouse-client.js';
import { tickColumns, validateTickVolumes } from './tick-validation.js';
import { rebuildTickBars } from './tick-bars.js';
import {
  aggregateBars,
  derivedPeriod,
  nextPeriodStart,
  periodStart,
} from './bar-periods.js';

/** Only identifiers validated by parseConfig are interpolated; values use CH parameters. */
export class MarketStore extends ClickHouseClient {
  readonly cryptoFactors: CryptoFactorData;
  readonly nearIndexSpot: NearIndexSpotHistory;
  readonly perpetualMinutes: PerpetualMinutes;
  readonly binanceIndicators: BinanceIndicators;
  private readonly live = new LiveMarket();
  private readonly readCaches = new Map<
    Engine,
    {
      bars: ReadCache<Bar[]>;
      quotes: ReadCache<Quote[]>;
      books: ReadCache<OrderBook[]>;
    }
  >();
  private cache(engine: Engine) {
    let cache = this.readCaches.get(engine);
    if (!cache) {
      cache = {
        bars: new ReadCache(1000, 64),
        quotes: new ReadCache(1000, 128),
        books: new ReadCache(1000, 128),
      };
      this.readCaches.set(engine, cache);
    }
    return cache;
  }
  observeQuotes(engine: Engine, quotes: Quote[]) {
    if (!quotes.length) return;
    this.cache(engine).quotes.clear();
    this.live.update(engine, quotes, [], []);
  }

  clearLive(engine = this.config.engine) {
    if (engine === 'binance') this.binanceIndicators.retain([]);
    this.readCaches.delete(engine);
    this.live.retainSymbols(engine, []);
  }

  constructor(config: QuantConfig) {
    super(config);
    this.nearIndexSpot = new NearIndexSpotHistory(config.tdxTradeStockHost);
    this.cryptoFactors = new CryptoFactorData(
      demoTransport(config.binanceProxyUrl),
    );
    this.perpetualMinutes = new PerpetualMinutes(
      demoTransport(config.binanceProxyUrl),
    );
    this.binanceIndicators = new BinanceIndicators(
      this,
      config.clickhouseReadOnly,
    );
  }
  async initialize() {
    if (this.config.clickhouseReadOnly) {
      // Market tables must have been provisioned by a writer. This switch
      // only suppresses market writes; StateStore still persists plugin state.
      for (const table of ['quotes', 'bars', 'order_books'])
        await this.request(`SELECT symbol FROM ${this.table(table)} LIMIT 0`);
      return;
    }
    // The database is provisioned by the operator. Do not require cluster-level CREATE DATABASE.
    await this.request(`CREATE TABLE IF NOT EXISTS ${this.table('quotes')} (
      engine LowCardinality(String), symbol LowCardinality(String), time Float64,
      last Nullable(Float64), preClose Nullable(Float64), open Nullable(Float64), high Nullable(Float64), low Nullable(Float64),
      volume Nullable(Float64), amount Nullable(Float64), openInterest Nullable(Float64), bid Nullable(Float64), ask Nullable(Float64),
      underlying String, version UInt64
    ) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(toDateTime(time, 'Asia/Shanghai')) ORDER BY (engine, symbol, time)`);
    await this.request(`CREATE TABLE IF NOT EXISTS ${this.table('bars')} (
      engine LowCardinality(String), symbol LowCardinality(String), duration UInt32, time UInt64,
      open Float64, high Float64, low Float64, close Float64, volume Float64, amount Nullable(Float64), openInterest Nullable(Float64), version UInt64
    ) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(toDateTime(time, 'Asia/Shanghai')) ORDER BY (engine, symbol, duration, time)`);
    await this.request(
      `ALTER TABLE ${this.table('bars')} ADD COLUMN IF NOT EXISTS amount Nullable(Float64) AFTER volume`,
    );
    await this.request(
      `ALTER TABLE ${this.table('bars')} ADD COLUMN IF NOT EXISTS openInterest Nullable(Float64) AFTER amount`,
    );
    // Separate receipt identity preserves depth-only changes even when source time
    // repeats or is unavailable. Retrying a batch keeps the same snapshot IDs.
    await this
      .request(`CREATE TABLE IF NOT EXISTS ${this.table('order_books')} (
      engine LowCardinality(String), symbol LowCardinality(String), snapshotId UUID,
      sourceTime Nullable(Float64), receivedAt Float64, timePrecision LowCardinality(String),
      bidPrices Array(Nullable(Float64)), bidVolumes Array(Nullable(Float64)),
      askPrices Array(Nullable(Float64)), askVolumes Array(Nullable(Float64)),
      volumeUnit LowCardinality(String), underlying String, version UInt64
    ) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(toDateTime(receivedAt, 'Asia/Shanghai'))
      ORDER BY (engine, symbol, receivedAt, snapshotId)`);
    await this.request(`CREATE TABLE IF NOT EXISTS ${this.table('ticks')} (
      engine LowCardinality(String), symbol LowCardinality(String), ${tickColumns}, version UInt64
    ) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(tradingDay)
      ORDER BY (engine, symbol, tradingDay, timeNs, tickId)`);
    for (const [name, columns] of [
      ['binance_trade_minutes', tradeMinuteColumns],
      ['binance_option_chains', optionChainColumns],
    ])
      await this.request(`CREATE TABLE IF NOT EXISTS ${this.table(name)} (
        engine LowCardinality(String), symbol LowCardinality(String), ${columns}, version UInt64
      ) ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(toDateTime(time,'UTC'))
        ORDER BY (engine,symbol,time)`);
  }
  async write(
    engine: Engine,
    quotes: Quote[],
    bars: Bar[],
    orderBooks: OrderBook[] = [],
    ownerId?: string,
    ticks: Tick[] = [],
    tradeMinutes: TradeMinute[] = [],
    optionChains: OptionChain[] = [],
  ) {
    if (this.config.clickhouseReadOnly) {
      this.readCaches.delete(engine);
      this.live.update(engine, quotes, bars, orderBooks);
      this.binanceIndicators.update(tradeMinutes, optionChains);
      return;
    }
    const version = Date.now();
    // A retry is safe: replacement keys identify a source quote or bar, not the ingestion time.
    for (const [table, rows] of [
      ['quotes', quotes],
      ['bars', bars],
      ['order_books', orderBooks],
      ['ticks', ticks],
      ['binance_trade_minutes', tradeMinutes],
      [
        'binance_option_chains',
        optionChains.map((c) => ({ ...c, chain: JSON.stringify(c.chain) })),
      ],
    ] as const) {
      if (!rows.length) continue;
      const body = rows
        .map((row) =>
          JSON.stringify({
            ...row,
            engine,
            // A retried partial page must never replace a later or finalized minute.
            version:
              'lastId' in row
                ? (row.lastId + 1) * 2 + Number(row.through >= row.time + 60)
                : version,
          }),
        )
        .join('\n');
      if (ownerId) {
        // Fencing is checked inside the insert, serialized with lease changes.
        // A producer whose lease expired cannot write after another takes over.
        const result = await this.execute(
          `INSERT INTO ${this.table(table)} SELECT * FROM input(${this.inputSchema(table)})
           WHERE EXISTS (SELECT 1 FROM ${this.table('quant_leases')} FINAL
             WHERE engine = {engine:String} AND ownerId = {ownerId:String} AND expiresAt > ${timeSql})
           FORMAT JSONEachRow`,
          { engine, ownerId },
          body,
          `collector:${engine}`,
        );
        if (!result.writtenRows) throw new Error('WRITER_LEASE_LOST');
      } else {
        await this.request(
          `INSERT INTO ${this.table(table)} FORMAT JSONEachRow`,
          {},
          body,
        );
      }
      const cache = this.cache(engine);
      if (table === 'bars' || table === 'ticks') cache.bars.clear();
      if (table === 'quotes') cache.quotes.clear();
      if (table === 'order_books') cache.books.clear();
    }
    this.binanceIndicators.update(tradeMinutes, optionChains);
  }
  private inputSchema(
    table:
      | 'quotes'
      | 'bars'
      | 'order_books'
      | 'ticks'
      | 'binance_trade_minutes'
      | 'binance_option_chains',
  ) {
    const prefix = 'engine String, symbol String';
    const columns = {
      quotes:
        'time Float64, last Nullable(Float64), preClose Nullable(Float64), open Nullable(Float64), high Nullable(Float64), low Nullable(Float64), volume Nullable(Float64), amount Nullable(Float64), openInterest Nullable(Float64), bid Nullable(Float64), ask Nullable(Float64), underlying String',
      bars: 'duration UInt32, time UInt64, open Float64, high Float64, low Float64, close Float64, volume Float64, amount Nullable(Float64), openInterest Nullable(Float64)',
      order_books:
        'snapshotId UUID, sourceTime Nullable(Float64), receivedAt Float64, timePrecision String, bidPrices Array(Nullable(Float64)), bidVolumes Array(Nullable(Float64)), askPrices Array(Nullable(Float64)), askVolumes Array(Nullable(Float64)), volumeUnit String, underlying String',
      ticks: tickColumns,
      binance_trade_minutes: tradeMinuteColumns,
      binance_option_chains: optionChainColumns,
    };
    return `'${prefix}, ${columns[table]}, version UInt64'`;
  }
  retainSymbols(engine: Engine, symbols: string[]) {
    if (engine === 'binance') this.binanceIndicators.retain(symbols);
    if (this.live.retainSymbols(engine, symbols))
      this.readCaches.delete(engine);
  }
  async latestBarTimes(engine: Engine, symbols: string[]) {
    const times: Record<string, Record<string, number>> = {};
    if (!symbols.length) return times;
    const rows = await this.rows<{
      symbol: string;
      duration: number;
      latest: number;
    }>(
      `SELECT symbol, duration, toFloat64(max(time)) AS latest FROM ${this.table('bars')}
       WHERE engine = {engine:String} AND duration IN (60,3600,86400)
         AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)')))
       GROUP BY symbol, duration`,
      { engine, symbols: JSON.stringify(symbols) },
    );
    for (const row of rows)
      (times[row.symbol] ??= {})[row.duration] = row.latest;
    return times;
  }
  async storedSymbols(engine: Engine, symbols: string[]): Promise<Set<string>> {
    return symbolsWithBars(this, engine, symbols);
  }
  async contractChanges(
    engine: Engine,
    symbol: string,
    from: number,
    to: number,
  ) {
    if (engine !== 'tqsdk') return [];
    const spans = await readContractSpans(this, symbol, from, to, {
      asOf: true,
      readOnly: this.config.clickhouseReadOnly,
    });
    const observations = new Map<number, string>();
    for (const span of spans) {
      observations.set(span.from, span.underlying);
      observations.set(span.to, span.underlying);
    }
    for (const point of this.live.contractChanges(engine, symbol))
      if (point.time <= to) observations.set(point.time, point.underlying);
    const sorted = [...observations].sort(([a], [b]) => a - b);
    // Keep the active contract at the left boundary plus subsequent observations.
    let first = 0;
    while (first + 1 < sorted.length && sorted[first + 1][0] <= from) first++;
    const inRange = sorted.slice(first);
    return inRange
      .filter(([, s], i) => !i || inRange[i - 1][1] !== s)
      .map(([time, underlying]) => ({ time, underlying }));
  }
  async storedDurations(engine: Engine, symbol: string): Promise<number[]> {
    const rows = await this.rows<{ duration: number }>(
      `SELECT DISTINCT duration FROM ${this.table('bars')}
       WHERE engine = {engine:String} AND symbol = {symbol:String}
       ORDER BY duration SETTINGS optimize_distinct_in_order = 1`,
      { engine, symbol },
    );
    return rows.map((row) => row.duration);
  }
  validateTickVolumes(engine: Engine, symbol: string, tradingDay: string) {
    return validateTickVolumes(this, engine, symbol, tradingDay);
  }
  async quotes(engine: Engine, symbols: string[]): Promise<Quote[]> {
    const unique = [...new Set(symbols)].sort();
    if (!unique.length) return [];
    return this.cache(engine).quotes.read(JSON.stringify(unique), () =>
      this.readQuotes(engine, unique),
    );
  }
  private async readQuotes(
    engine: Engine,
    symbols: string[],
  ): Promise<Quote[]> {
    const now = Date.now() / 1000;
    const hits = this.live
      .quotes(engine, symbols, [])
      .filter((q) => q.time <= now && q.time >= now - 2);
    const hot = new Set(hits.map((q) => q.symbol));
    const missing = [...new Set(symbols)].filter((s) => !hot.has(s));
    if (!missing.length) return hits;
    const text = await this.request(
      `SELECT symbol, time, last, preClose, open, high, low, volume, amount, openInterest, bid, ask, underlying
      FROM ${this.table('quotes')} FINAL WHERE engine = {engine:String} AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)')))
      AND (symbol,time) IN (SELECT symbol, max(time) FROM ${this.table('quotes')} WHERE engine = {engine:String}
        AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)'))) GROUP BY symbol)
      FORMAT JSON`,
      { engine, symbols: JSON.stringify(missing) },
    );
    const saved: Quote[] = JSON.parse(text).data;
    return this.live.quotes(engine, symbols, [...hits, ...saved]);
  }
  async orderBooks(engine: Engine, symbols: string[]): Promise<OrderBook[]> {
    const unique = [...new Set(symbols)].sort();
    if (!unique.length) return [];
    return this.cache(engine).books.read(JSON.stringify(unique), () =>
      this.readOrderBooks(engine, unique),
    );
  }
  private async readOrderBooks(
    engine: Engine,
    symbols: string[],
  ): Promise<OrderBook[]> {
    if (!symbols.length) return [];
    const params: Record<string, string> = { engine };
    // Locate one immutable primary key per symbol before reading depth arrays.
    // FINAL + LIMIT BY over all history loads/sorts every historical snapshot.
    // Retries share a key, so only the bounded payload lookup needs FINAL.
    const latest = [...new Set(symbols)].map((symbol, index) => {
      params[`symbol${index}`] = symbol;
      return `(SELECT symbol, receivedAt, snapshotId
        FROM ${this.table('order_books')}
        WHERE engine = {engine:String} AND symbol = {symbol${index}:String}
        ORDER BY receivedAt DESC, snapshotId DESC LIMIT 1)`;
    });
    const text = await this.request(
      `SELECT symbol, snapshotId, sourceTime, receivedAt, timePrecision,
        bidPrices, bidVolumes, askPrices, askVolumes, volumeUnit, underlying
       FROM ${this.table('order_books')} FINAL
       WHERE engine = {engine:String}
         AND (symbol, receivedAt, snapshotId) IN (${latest.join(' UNION ALL ')})
       ORDER BY receivedAt DESC, snapshotId DESC FORMAT JSON`,
      params,
    );
    const saved: OrderBook[] = JSON.parse(text).data;
    return this.config.clickhouseReadOnly
      ? this.live.orderBooks(engine, symbols, saved)
      : saved;
  }
  localMinutes(
    engine: Engine,
    symbols: string[],
    since: number,
    before: number,
  ) {
    if (!this.config.clickhouseReadOnly) return [];
    return symbols.flatMap((symbol) =>
      this.live.bars(engine, symbol, 60, before, [], 1000, since - 1),
    );
  }

  async minuteSnapshot(
    engine: Engine,
    symbols: string[],
    minute: number,
    since = minute,
  ): Promise<Bar[]> {
    const saved = await this.rows<Bar>(
      `SELECT symbol, duration, toFloat64(time) AS time, open, high, low, close, COLUMNS('^(volume|openInterest)$')
       FROM ${this.table('bars')} FINAL WHERE engine={engine:String} AND duration=60
       AND time BETWEEN {since:UInt64} AND {minute:UInt64}
       AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)'))) ORDER BY symbol, time`,
      {
        engine,
        since: String(since),
        minute: String(minute),
        symbols: JSON.stringify(symbols),
      },
    );
    if (!this.config.clickhouseReadOnly) return saved;
    const byMinute = new Map(
      saved.map((row) => [`${row.symbol}:${row.time}`, row]),
    );
    for (const live of this.localMinutes(engine, symbols, since, minute + 1))
      byMinute.set(`${live.symbol}:${live.time}`, live);
    return [...byMinute.values()];
  }

  async bars(
    engine: Engine,
    symbol: string,
    duration: number,
    query:
      | number
      | {
          before?: number;
          after?: number;
          limit?: number;
          order?: 'asc' | 'desc';
          singleThread?: boolean;
          rebuildTicks?: boolean;
        } = {},
  ): Promise<Bar[]> {
    const {
      before,
      after,
      limit: pageSize = 1000,
      order,
      singleThread = false,
      rebuildTicks = true,
    } = typeof query === 'number' ? { before: query } : query;
    const key = JSON.stringify([
      symbol,
      duration,
      before,
      after,
      pageSize,
      order,
      singleThread,
      rebuildTicks,
    ]);
    return this.cache(engine).bars.read(key, () =>
      this.readBars(engine, symbol, duration, {
        before,
        after,
        pageSize,
        order,
        singleThread,
        rebuildTicks,
      }),
    );
  }
  private async readBars(
    engine: Engine,
    symbol: string,
    duration: number,
    {
      before,
      after,
      pageSize,
      order,
      singleThread,
      rebuildTicks,
    }: {
      before?: number;
      after?: number;
      pageSize: number;
      order?: 'asc' | 'desc';
      singleThread: boolean;
      rebuildTicks: boolean;
    },
  ) {
    const forward = order ? order === 'asc' : after !== undefined;
    const period = derivedPeriod(duration, pageSize, engine);
    const sourceDuration = period?.source ?? duration;
    const limit = period?.limit ?? pageSize;
    const boundary =
      before === undefined
        ? Math.floor(Date.now() / 1000) + 86400
        : period
          ? Math.max(0, periodStart(before, duration, symbol))
          : before;
    // Derived periods must start at a full group when paging forward.
    const lowerBoundary =
      after === undefined
        ? undefined
        : period
          ? nextPeriodStart(after, duration, symbol) - 1
          : after;
    const text = await this.request(
      // The column matcher also reads older schemas through SELECT-only accounts.
      `SELECT symbol, duration, toFloat64(time) AS time, open, high, low, close, COLUMNS('^(volume|amount)$')
      FROM ${this.table('bars')} FINAL WHERE engine = {engine:String} AND symbol = {symbol:String} AND duration = {duration:UInt32}
      AND time < {before:UInt64}
      ${lowerBoundary !== undefined ? 'AND time > {after:UInt64}' : ''}
      ORDER BY time ${forward ? 'ASC' : 'DESC'} LIMIT {limit:UInt32}
      ${singleThread ? 'SETTINGS max_threads=1, max_block_size=1000' : ''} FORMAT JSON`,
      {
        engine,
        symbol,
        duration: String(sourceDuration),
        before: String(boundary),
        limit: String(limit),
        ...(lowerBoundary !== undefined
          ? { after: String(lowerBoundary) }
          : {}),
      },
    );
    const saved: Bar[] = JSON.parse(text).data;
    if (!forward) saved.reverse();
    const bars = this.config.clickhouseReadOnly
      ? this.live.bars(
          engine,
          symbol,
          sourceDuration,
          boundary,
          saved,
          limit,
          lowerBoundary,
          forward,
        )
      : saved;
    const result = period
      ? aggregateBars(bars, duration, pageSize, forward)
      : bars;
    return rebuildTicks
      ? rebuildTickBars(this, engine, symbol, duration, result)
      : result;
  }

  async barsAround(
    engine: Engine,
    symbol: string,
    duration: number,
    time: number,
  ): Promise<BarWindow> {
    const limit = BAR_JUMP_RADIUS + 1;
    const [left, right] = await Promise.all([
      this.bars(engine, symbol, duration, {
        before: derivedPeriod(duration, undefined, engine)
          ? nextPeriodStart(time, duration, symbol)
          : time + 1,
        limit,
      }),
      this.bars(engine, symbol, duration, { after: time, limit }),
    ]);
    const bars = [...left, ...right];
    if (!bars.length) return { bars, targetTime: null };
    const previous = left.at(-1);
    const next = right[0];
    const containsTime =
      previous &&
      time <
        (derivedPeriod(duration, undefined, engine)
          ? nextPeriodStart(previous.time, duration, symbol)
          : previous.time + duration);
    const usePrevious =
      previous &&
      (containsTime || !next || time - previous.time <= next.time - time);
    const index = usePrevious ? left.length - 1 : left.length;
    return {
      bars: bars.slice(
        Math.max(0, index - BAR_JUMP_RADIUS),
        index + BAR_JUMP_RADIUS + 1,
      ),
      targetTime: bars[index].time,
    };
  }
}
