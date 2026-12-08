import { replayBarEnd } from '../../replay-types.js';
import type { FootprintData, FootprintLevel } from '../../footprint.js';
import {
  isBinanceAnalytics,
  type AtmIvPoint,
  type AtmIvScope,
  type AtmIvSeries,
  type GexResult,
  type GexScope,
} from '../../gex.js';
import {
  calculateAtmIv,
  calculateGex,
  type OptionMark,
} from '../gex/calculation.js';
import { ClickHouseClient, ClickHouseError } from '../clickhouse-client.js';
import { ReadCache } from '../read-cache.js';

export interface TradeMinute {
  symbol: string;
  time: number;
  through: number;
  lastId: number;
  prices: number[];
  buys: number[];
  sells: number[];
}
export interface OptionChain {
  symbol: string;
  time: number;
  spot: number;
  chain: OptionMark[];
}
export interface TradeHistory {
  complete: number[];
  partial: TradeMinute[];
}
export const tradeMinuteColumns =
  'time UInt32, through Float64, lastId Float64, prices Array(Float64), buys Array(Float64), sells Array(Float64)';
export const optionChainColumns = 'time UInt32, spot Float64, chain String';
type Totals = {
  start: number;
  minutes: number;
  closed: number;
  levels: [number[], number[], number[]];
};
type StoredChain = Omit<OptionChain, 'chain'> & { chain: string };

/** The writer owns acquisition. All chart and image readers share local/ClickHouse snapshots. */
export class BinanceIndicators {
  private minutes = new Map<string, Map<number, TradeMinute>>();
  private chains = new Map<string, Map<number, OptionChain>>();
  private footprints = new ReadCache<FootprintData>(3000, 32);
  private gex = new ReadCache<GexResult>(5000, 96);
  private atmIv = new ReadCache<AtmIvSeries>(5000, 64);
  constructor(
    private db: ClickHouseClient,
    private readOnly: boolean,
  ) {}

  private async rows<T>(sql: string, params: Record<string, string>) {
    try {
      return await this.db.rows<T>(sql, params);
    } catch (e) {
      // Older read-only installations can still collect live data in memory.
      if (this.readOnly && e instanceof ClickHouseError && e.code === 60)
        return [];
      throw e;
    }
  }
  update(minutes: TradeMinute[], chains: OptionChain[]) {
    if (minutes.length) this.footprints.clear();
    if (chains.length) {
      this.gex.clear();
      this.atmIv.clear();
    }
    if (!this.readOnly) return;
    this.remember(this.minutes, minutes, 180);
    this.remember(this.chains, chains, 60);
  }
  private remember<T extends { symbol: string; time: number }>(
    map: Map<string, Map<number, T>>,
    rows: T[],
    limit: number,
  ) {
    for (const row of rows) {
      let times = map.get(row.symbol);
      if (!times) map.set(row.symbol, (times = new Map()));
      times.set(row.time, row);
      if (times.size > limit) times.delete(Math.min(...times.keys()));
    }
  }
  retain(symbols: string[]) {
    for (const key of this.minutes.keys())
      if (!symbols.includes(key)) this.minutes.delete(key);
    for (const key of this.chains.keys())
      if (!symbols.includes(key)) this.chains.delete(key);
  }
  async seeds(symbols: string[], historyBars = 0) {
    const tradeMinutes: Record<string, TradeMinute> = {},
      tradeHistory: Record<string, TradeHistory> = {},
      optionTimes: Record<string, number> = {};
    const wanted = symbols.filter(isBinanceAnalytics);
    if (!wanted.length) return { tradeMinutes, optionTimes, tradeHistory };
    const filter =
      " WHERE engine='binance' AND has(JSONExtract({symbols:String},'Array(String)'),symbol)";
    const params = { symbols: JSON.stringify(wanted) };
    const [minutes, times, history] = await Promise.all([
      this.rows<TradeMinute>(
        'SELECT symbol,time,through,lastId,prices,buys,sells FROM ' +
          this.db.table('binance_trade_minutes') +
          filter +
          ' ORDER BY symbol,time DESC, lastId DESC, through DESC LIMIT 1 BY symbol',
        params,
      ),
      this.rows<{ symbol: string; time: number }>(
        'SELECT symbol,max(time) AS time FROM ' +
          this.db.table('binance_option_chains') +
          filter +
          ' GROUP BY symbol',
        params,
      ),
      historyBars
        ? this.rows<TradeMinute>(
            `SELECT symbol,time,through,lastId,
        if(through<time+60,m.prices,[]) AS prices, if(through<time+60,m.buys,[]) AS buys, if(through<time+60,m.sells,[]) AS sells
        FROM ${this.db.table('binance_trade_minutes')} AS m FINAL ${filter} AND time >= {since:UInt32}`,
            {
              ...params,
              since: String(
                (Math.floor(Date.now() / 60000) - historyBars) * 60,
              ),
            },
          )
        : [],
    ]);
    for (const row of minutes) tradeMinutes[row.symbol] = row;
    for (const row of times) optionTimes[row.symbol] = row.time;
    for (const s of wanted) {
      const coverage = new Map(
        history.filter((r) => r.symbol === s).map((r) => [r.time, r]),
      );
      for (const row of this.minutes.get(s)?.values() ?? []) {
        coverage.set(row.time, row);
        const saved = tradeMinutes[s];
        if (
          !saved ||
          row.time > saved.time ||
          (row.time === saved.time && row.through >= saved.through)
        )
          tradeMinutes[s] = row;
      }
      for (const t of this.chains.get(s)?.keys() ?? [])
        optionTimes[s] = Math.max(t, optionTimes[s] ?? 0);
      tradeHistory[s] = { complete: [], partial: [] };
      for (const row of coverage.values()) {
        if (row.through >= row.time + 60)
          tradeHistory[s].complete.push(row.time);
        else tradeHistory[s].partial.push(row);
      }
    }
    return { tradeMinutes, optionTimes, tradeHistory };
  }
  footprint(
    symbol: string,
    starts: readonly number[],
    duration: number,
    asOf: number,
    ends?: readonly number[],
  ) {
    const limits = starts.map((s, i) =>
      Math.min(
        replayBarEnd(s, duration),
        ends?.[i] ?? Infinity,
        starts[i + 1] ?? Infinity,
        Math.floor(asOf),
      ),
    );
    return this.footprints.read(
      JSON.stringify([symbol, starts, limits]),
      async () => {
        const live = [...(this.minutes.get(symbol)?.values() ?? [])].filter(
          (r) => r.time >= starts[0] && r.time < limits.at(-1)!,
        );
        const rows = await this.rows<Totals>(
          `
        WITH JSONExtract({starts:String},'Array(UInt32)') AS starts,
             JSONExtract({ends:String},'Array(Float64)') AS ends,
             arrayLastIndex(x -> x <= time, starts) AS idx
        SELECT starts[idx] AS start, toUInt32(count()) AS minutes,
               toUInt32(countIf(through >= time + 60)) AS closed, sumMap(prices,buys,sells) AS levels
        FROM ${this.db.table('binance_trade_minutes')} FINAL
        WHERE engine='binance' AND symbol={symbol:String} AND time >= {first:UInt32} AND time < {last:Float64}
          AND time < ends[idx] AND through <= ends[idx]
          AND NOT has(JSONExtract({live:String},'Array(UInt32)'),time)
        GROUP BY start`,
          {
            symbol,
            starts: JSON.stringify(starts),
            ends: JSON.stringify(limits),
            first: String(starts[0]),
            last: String(limits.at(-1)),
            live: JSON.stringify(live.map((r) => r.time)),
          },
        );
        const totals = new Map(rows.map((r) => [r.start, r]));
        for (const r of live) {
          let i = starts.length - 1;
          while (i >= 0 && starts[i] > r.time) i--;
          if (i < 0 || r.time >= limits[i] || r.through > limits[i]) continue;
          let total = totals.get(starts[i]);
          if (!total)
            totals.set(
              starts[i],
              (total = {
                start: starts[i],
                minutes: 0,
                closed: 0,
                levels: [[], [], []],
              }),
            );
          total.minutes++;
          if (r.through >= r.time + 60) total.closed++;
          for (let j = 0; j < r.prices.length; j++) {
            total.levels[0].push(r.prices[j]);
            total.levels[1].push(r.buys[j]);
            total.levels[2].push(r.sells[j]);
          }
        }
        let missing = false;
        const bars = starts.flatMap((start, i) => {
          const end = limits[i];
          if (end <= start) return [];
          const total = totals.get(start);
          const full = Math.floor((end - start) / 60);
          if (
            !total ||
            total.closed < full ||
            total.minutes < Math.ceil((end - start) / 60)
          ) {
            missing = true;
            return [];
          }
          const levels = new Map<number, FootprintLevel>();
          const [prices, buy, sell] = total.levels;
          prices.forEach((price, j) => {
            const level = levels.get(price) ?? {
              price,
              buy: 0,
              sell: 0,
              unknown: 0,
            };
            level.buy += buy[j];
            level.sell += sell[j];
            levels.set(price, level);
          });
          for (const level of levels.values()) {
            level.buy = Number(level.buy.toFixed(8));
            level.sell = Number(level.sell.toFixed(8));
          }
          return [
            {
              time: start,
              levels: [...levels.values()].sort((a, b) => a.price - b.price),
            },
          ];
        });
        return {
          bars,
          warnings: missing
            ? ['部分 K 线缺少完整的 Binance 聚合成交，已留空。']
            : [],
        };
      },
    );
  }
  exposure(symbol: string, asOf: number, scope: GexScope) {
    const end = Math.floor(asOf);
    return this.gex.read(
      JSON.stringify([symbol, end, scope]),
      async (): Promise<GexResult> => {
        const [stored] = await this.rows<StoredChain>(
          `SELECT symbol,time,spot,chain FROM ${this.db.table('binance_option_chains')} FINAL
        WHERE engine='binance' AND symbol={symbol:String} AND time <= {end:UInt32} AND time >= {from:UInt32}
        ORDER BY time DESC LIMIT 1`,
          { symbol, end: String(end), from: String(Math.max(0, end - 180)) },
        );
        let frame: OptionChain | undefined = stored && {
          ...stored,
          chain: JSON.parse(stored.chain),
        };
        for (const row of this.chains.get(symbol)?.values() ?? [])
          if (
            row.time <= end &&
            row.time >= end - 180 &&
            row.time >= (frame?.time ?? 0)
          )
            frame = row;
        if (!frame) return { message: '所选时点缺少 Binance 期权快照。' };
        const listed = [...new Set(frame.chain.map((m) => m.expiry))]
          .filter((e) => Date.parse(e) > end * 1000)
          .sort();
        const expiries =
          scope === 'next'
            ? listed.slice(1, 2)
            : listed.slice(0, scope === 'both' ? 2 : 1);
        if (expiries.length !== (scope === 'both' ? 2 : 1))
          return { message: '所选时点缺少对应到期日的 Binance 期权链。' };
        const snapshot = calculateGex(
          frame.chain.filter((m) => expiries.includes(m.expiry)),
          expiries,
          frame.time,
          frame.spot,
          frame.spot,
          'binance',
        );
        return { snapshot: { ...snapshot, currency: 'USDT' } };
      },
    );
  }
  atmIvSeries(
    symbol: string,
    starts: readonly number[],
    duration: number,
    scope: AtmIvScope,
    asOf: number,
    ends?: readonly number[],
  ) {
    const cutoff = Math.floor(asOf);
    const limits = starts.map((s, i) =>
      Math.min(
        replayBarEnd(s, duration),
        ends?.[i] ?? Infinity,
        starts[i + 1] ?? Infinity,
        cutoff,
      ),
    );
    return this.atmIv.read(
      JSON.stringify([symbol, starts, limits, scope]),
      async (): Promise<AtmIvSeries> => {
        if (!starts.length) return { points: [] };
        const first = starts[0],
          last = Math.max(...limits);
        if (last <= first) return { points: [] };
        const stored = await this.rows<{
          barTime: number;
          time: number;
          spot: number;
          chain: string;
        }>(
          `WITH JSONExtract({starts:String},'Array(UInt32)') AS starts,
                JSONExtract({ends:String},'Array(Float64)') AS ends,
                arrayLastIndex(x -> x <= time, starts) AS idx
           SELECT toFloat64(starts[idx]) AS barTime,
                  toFloat64(argMax(time, time)) AS time,
                  argMax(spot, time) AS spot,
                  argMax(chain, time) AS chain
           FROM ${this.db.table('binance_option_chains')} FINAL
           WHERE engine='binance' AND symbol={symbol:String}
             AND time >= {first:UInt32} AND time < {last:Float64}
             AND idx > 0 AND time < ends[idx]
           GROUP BY barTime`,
          {
            symbol,
            starts: JSON.stringify(starts),
            ends: JSON.stringify(limits),
            first: String(first),
            last: String(last),
          },
        );
        const byBar = new Map<number, OptionChain>();
        for (const row of stored) {
          byBar.set(row.barTime, {
            symbol,
            time: row.time,
            spot: row.spot,
            chain: JSON.parse(row.chain),
          });
        }
        for (const row of this.chains.get(symbol)?.values() ?? []) {
          let i = starts.length - 1;
          while (i >= 0 && starts[i] > row.time) i--;
          if (i < 0 || row.time >= limits[i]) continue;
          const prev = byBar.get(starts[i]);
          if (!prev || row.time >= prev.time) byBar.set(starts[i], row);
        }
        const points: AtmIvPoint[] = [];
        for (const barTime of starts) {
          const frame = byBar.get(barTime);
          if (!frame) continue;
          const listed = [...new Set(frame.chain.map((m) => m.expiry))]
            .filter((e) => Date.parse(e) > frame.time * 1000)
            .sort();
          const expiry = scope === 'next' ? listed[1] : listed[0];
          if (!expiry) continue;
          const iv = calculateAtmIv(
            frame.chain,
            expiry,
            frame.time,
            frame.spot,
            'binance',
          );
          if (iv !== null) points.push({ time: barTime, iv, expiry });
        }
        return { points };
      },
    );
  }
}
