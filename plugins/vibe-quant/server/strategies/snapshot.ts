import {
  continuousFamily,
  isNearIndex,
  type Bar,
  type Engine,
  type Instrument,
} from '../../shared.js';
import type { BacktestInput } from '../../strategy-types.js';
import type { MarketStore } from '../clickhouse.js';
import type { StateStore } from '../state-store.js';
import { ClickHouseError } from '../clickhouse-client.js';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_BACKTEST_BARS } from './limits.js';
import { indexOptionSeries } from '../../option-families.js';
import { historicalInstrument } from '../symbols.js';
import { optionChain, optionVolumePrefix } from './option-chain.js';
import type { CalendarLoader } from '../near-index.js';
import {
  nearLegs,
  addNearExecutionBars,
  nearContractInstrument,
  type NearLeg,
} from './near-index.js';
import { completeFiveMinuteBars } from './signal-bars.js';

export interface RawSnapshot {
  engine: Engine;
  config: BacktestInput;
  instruments: Record<string, Instrument>;
  mappings: Record<string, { time: number; underlying: string }[]>;
  bars: Bar[];
  near_execution_minutes?: number;
  option_volume_prefix?: { symbol: string; stamp: number; lots: number }[];
  derived_bars?: {
    symbol: string;
    duration: number;
    source_duration: number;
    count: number;
    replaced: number;
  }[];
}
/** Read through the same market store as the chart, then freeze before user code executes. */
export async function collectSnapshot(
  store: MarketStore,
  state: StateStore,
  engine: Engine,
  config: BacktestInput,
  signal: AbortSignal,
  monitorReplay = false,
  calendar?: CalendarLoader,
): Promise<RawSnapshot> {
  const result: RawSnapshot = {
    engine,
    config,
    instruments: {},
    mappings: {},
    bars: [],
  };
  const requests = new Map<string, [string, number]>();
  const read = async <T>(operation: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await operation();
      } catch (error) {
        const transient =
          (error instanceof ClickHouseError && error.code === 241) ||
          (error instanceof Error && error.name === 'TimeoutError');
        if (!transient || attempt >= 3) throw error;
        // These calls only read a page/catalog entry, so retry cannot duplicate a write.
        await delay(500 * 2 ** attempt, undefined, { signal });
      }
    }
  };
  const loaded = new Set<string>();
  const loadSeries = async (
    symbol: string,
    duration: number,
    start = config.start,
    end = config.end,
  ) => {
    const key = `${symbol}:${duration}`;
    if (loaded.has(key)) return;
    loaded.add(key);
    // Match the market table's Shanghai monthly partitions. A LIMIT alone
    // still merges every remaining FINAL partition on a multi-year request.
    let windowStart = start;
    while (windowStart < end) {
      const local = new Date((windowStart + 8 * 3600) * 1000);
      const before = Math.min(
        end,
        Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) / 1000 -
          8 * 3600,
      );
      let after = windowStart - 1;
      while (true) {
        signal.throwIfAborted();
        const rows = await read(() =>
          store.bars(engine, symbol, duration, {
            after,
            before,
            limit: 1000,
            singleThread: true,
            // Continuous-price research freezes the stored main bars and
            // deliberately has no dependency on actual-contract Tick history.
            rebuildTicks:
              !isNearIndex(symbol) &&
              !(
                ['continuous_price', 'points'].includes(
                  config.execution_model ?? '',
                ) && symbol === config.symbol
              ),
          }),
        );
        result.bars.push(...rows);
        if (result.bars.length > MAX_BACKTEST_BARS)
          throw new Error('单次回测最多 500,000 根数据 K 线，请缩短区间');
        if (rows.length < 1000) break;
        const next = rows.at(-1)!.time;
        if (next <= after) throw new Error('历史数据分页未前进');
        after = next;
      }
      windowStart = before;
    }
  };
  const legs: NearLeg[] = [];
  const instrument = async (symbol: string) => {
    signal.throwIfAborted();
    const item =
      result.instruments[symbol] ??
      (await read(() => state.instrument(engine, symbol)));
    if (
      !item ||
      item.kind === 'option' ||
      (item.kind === 'continuous' &&
        (!continuousFamily(symbol) ||
          (!monitorReplay &&
            !symbol.startsWith('KQ.m@') &&
            !isNearIndex(symbol))))
    )
      throw new Error(`不支持的回测标的：${symbol}`);
    result.instruments[symbol] = item;
    return item;
  };
  const request = (symbol: string, duration: number) =>
    requests.set(`${symbol}:${duration}`, [
      symbol,
      duration === 180 ? 60 : duration,
    ]);
  for (const symbol of new Set([
    config.symbol,
    ...(config.benchmark_symbol ? [config.benchmark_symbol] : []),
  ])) {
    const item = await instrument(symbol);
    request(symbol, config.duration);
    if (
      item.kind !== 'continuous' ||
      (['continuous_price', 'points'].includes(config.execution_model ?? '') &&
        symbol === config.symbol)
    )
      request(symbol, 60);
    else if (isNearIndex(symbol)) {
      const offset = result.bars.length;
      await loadSeries(symbol, 60);
      const runs = await nearLegs(
        item,
        result.bars.slice(offset),
        config.start,
        config.end,
        signal,
        calendar,
      );
      result.mappings[symbol] = runs.map(({ time, underlying }) => ({
        time,
        underlying,
      }));
      for (const leg of runs) {
        const contract = leg.underlying;
        const known =
          result.instruments[contract] ??
          (await read(() => state.instrument(engine, contract)));
        result.instruments[contract] = nearContractInstrument(
          item,
          contract,
          known,
        );
        legs.push(leg);
      }
    } else {
      const initial = await store.rows<{ time: number; underlying: string }>(
        `SELECT time, underlying FROM ${store.table('quotes')} FINAL
        WHERE engine={engine:String} AND symbol={symbol:String} AND time <= {start:Float64} ORDER BY time DESC LIMIT 1`,
        { engine, symbol, start: String(config.start) },
      );
      const sparse =
        monitorReplay && config.option_execution && symbol === config.symbol;
      if (sparse) request(symbol, 60);
      if (!initial[0]?.underlying && !sparse)
        throw new Error(
          `${symbol} 缺少起始时点的历史主力映射，请补齐数据或调整起始时间`,
        );
      const changes = await store.rows<{ time: number; underlying: string }>(
        `SELECT time, underlying FROM (
        SELECT time, underlying, lagInFrame(underlying, 1, {initial:String}) OVER (ORDER BY time ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS previous
        FROM ${store.table('quotes')} FINAL WHERE engine={engine:String} AND symbol={symbol:String} AND time > {start:Float64} AND time < {end:Float64}
        ) WHERE underlying != previous ORDER BY time LIMIT 101`,
        {
          engine,
          symbol,
          start: String(config.start),
          end: String(config.end),
          initial: initial[0]?.underlying ?? '',
        },
      );
      if (changes.length > 100)
        throw new Error('主力切换次数超过单次回测限制，请缩短时间范围');
      result.mappings[symbol] = [...initial, ...changes];
      const contracts = new Set(
        result.mappings[symbol].map((row) => row.underlying),
      );
      if (contracts.size > 24)
        throw new Error('单次回测最多包含 24 个实际合约，请缩短时间范围');
      for (const contract of contracts) {
        if (sparse && !contract) continue;
        if (
          !contract ||
          !contract.startsWith(symbol.slice(5)) ||
          !/^\d+$/.test(contract.slice(symbol.length - 5))
        )
          throw new Error('历史主力映射包含不匹配的实际合约');
        if (sparse) {
          const item = await read(() => state.instrument(engine, contract));
          if (!item) {
            for (const row of result.mappings[symbol])
              if (row.underlying === contract) row.underlying = '';
            continue;
          }
          result.instruments[contract] = item;
        }
        if ((await instrument(contract)).kind !== 'future')
          throw new Error('主连必须映射到期货合约');
        request(contract, 60);
      }
    }
  }
  if (config.option_execution) {
    const sources = result.mappings[config.symbol]
      ?.map((row) => row.underlying)
      .filter(Boolean) ?? [config.symbol];
    const options = await read(() =>
      optionChain(
        store,
        engine,
        [...new Set(sources)],
        config.start,
        config.end,
      ),
    );
    for (const item of options) {
      result.instruments[item.symbol] = item;
    }
    // Load the archived minute series in bounded batches. Reading only rows in
    // the requested window also handles contracts with no local observations.
    const symbols = options.map((item) => item.symbol);
    if (symbols.length)
      result.option_volume_prefix = await read(() =>
        optionVolumePrefix(store, engine, symbols, config.start),
      );
    for (const ref of new Set(
      sources.map((source) => indexOptionSeries(source)?.underlying),
    )) {
      if (ref && !result.instruments[ref]) {
        result.instruments[ref] = historicalInstrument(ref);
        symbols.push(ref);
      } else if (ref) request(ref, 60);
    }
    for (let offset = 0; offset < symbols.length; offset += 40) {
      const room = MAX_BACKTEST_BARS - result.bars.length;
      const bars = await read(() =>
        store.rows<Bar>(
          `SELECT symbol, duration, toFloat64(time) AS time, open, high, low, close, volume
         FROM ${store.table('bars')} FINAL WHERE engine={engine:String} AND duration=60
           AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)')))
           AND time >= {start:UInt64} AND time < {end:UInt64}
         ORDER BY symbol, time LIMIT {limit:UInt32}`,
          {
            engine,
            symbols: JSON.stringify(symbols.slice(offset, offset + 40)),
            start: String(config.start),
            end: String(config.end),
            limit: String(room + 1),
          },
        ),
      );
      if (bars.length > room)
        throw new Error('期权链超过单次回测数据上限，请缩短区间');
      for (const bar of bars) result.bars.push(bar);
    }
  }
  for (const [symbol, duration] of requests.values())
    await loadSeries(symbol, duration);
  for (const leg of legs) {
    await loadSeries(
      leg.underlying,
      60,
      leg.minutes[0].time,
      leg.minutes.at(-1)!.time + 60,
    );
  }
  if (legs.length) addNearExecutionBars(result, legs);
  if (config.duration === 300) {
    for (const symbol of new Set([
      config.symbol,
      ...(config.benchmark_symbol ? [config.benchmark_symbol] : []),
    ])) {
      const derived = completeFiveMinuteBars(result.bars, symbol, config.end);
      if (!derived.length) continue;
      const times = new Set(derived.map((bar) => bar.time));
      const remaining = result.bars.filter(
        (bar) =>
          !(
            bar.symbol === symbol &&
            bar.duration === 300 &&
            times.has(bar.time)
          ),
      );
      const replaced = result.bars.length - remaining.length;
      if (remaining.length + derived.length > MAX_BACKTEST_BARS)
        throw new Error('单次回测最多 500,000 根数据 K 线，请缩短区间');
      result.bars = remaining.concat(derived);
      (result.derived_bars ??= []).push({
        symbol,
        duration: 300,
        source_duration: 60,
        count: derived.length,
        replaced,
      });
    }
  }
  if (engine === 'binance') {
    // MarketStore may share cached bar objects with the chart. Enrich only the frozen copy.
    result.bars = result.bars.map((bar) => ({ ...bar }));
    await store.perpetualMinutes.enrich(result.bars, config.end, signal);
  }
  return result;
}
