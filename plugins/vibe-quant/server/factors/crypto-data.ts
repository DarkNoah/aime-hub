import type { Bar } from '../../shared.js';
import { factorRequirements, factorMarket } from '../../factor-types.js';
import { demoTransport } from '../paper-trading/binance-demo.js';
import { ReadCache } from '../read-cache.js';

const intervals = new Map([
  [60, '1m'],
  [180, '3m'],
  [300, '5m'],
  [900, '15m'],
  [1800, '30m'],
  [3600, '1h'],
  [86400, '1d'],
]);
const day = 86400;
const futures = 'https://fapi.binance.com';
const spot = 'https://data-api.binance.vision';
const fields = [
  'funding_rate',
  'open_interest',
  'taker_buy',
  'spot_close',
] as const;
type Field = (typeof fields)[number];
type ResearchBar = Bar & Partial<Record<Field, number>>;
type Observation = { time: number; value: number; volume?: number };

// Only published crypto expressions (including copied definitions) request public data.
export function cryptoInputs(sources: string[]): Field[] {
  const expressions = sources
    .filter((source) => source.includes('ExpressionFactor'))
    .flatMap((source) =>
      [...source.matchAll(/^\s*expression\s*=\s*['"]([^'"\n]+)['"]/gm)].map(
        (m) => m[1],
      ),
    );
  return fields.filter((field) =>
    expressions.some((expr) => new RegExp('\\b' + field + '\\b').test(expr)),
  );
}

function numeric(value: unknown) {
  if (
    (typeof value !== 'string' && typeof value !== 'number') ||
    String(value).trim() === '' ||
    !Number.isFinite(Number(value))
  )
    throw new Error('Binance 因子数据缺少有效数值');
  return Number(value);
}

/** Enrich private run snapshots only. Do not mutate the shared market cache. */
export class CryptoFactorData {
  private cache = new ReadCache<Observation[]>(300_000, 128);
  constructor(private transport: ReturnType<typeof demoTransport>) {}

  private page(
    field: Field,
    symbol: string,
    duration: number,
    start: number,
    end: number,
  ) {
    const pair = symbol.slice(8).replace(/-PERP$/, '');
    const perpetual = symbol.endsWith('-PERP');
    const isSpot = !perpetual || field === 'spot_close';
    const funding = field === 'funding_rate',
      oi = field === 'open_interest';
    const path = funding
      ? '/fapi/v1/fundingRate'
      : oi
        ? '/futures/data/openInterestHist'
        : isSpot
          ? '/api/v3/klines'
          : '/fapi/v1/klines';
    const url = new URL(path, isSpot ? spot : futures);
    url.search = new URLSearchParams({
      symbol: pair,
      startTime: String(start * 1000),
      endTime: String(end * 1000 - 1),
      limit: '500',
      ...(!funding
        ? { [oi ? 'period' : 'interval']: intervals.get(duration)! }
        : {}),
      ...(isSpot && !perpetual ? { timeZone: '8' } : {}),
    }).toString();
    return this.cache.read(
      field + url.href,
      async () => {
        const response = await this.transport(url, 'GET', {});
        if (response.status !== 200)
          throw new Error(
            `Binance ${field} HTTP ${response.status}（${symbol}）`,
          );
        const rows: unknown = JSON.parse(response.text);
        if (!Array.isArray(rows)) throw new Error('Binance 因子数据格式无效');
        return rows.map((row) => {
          if (funding || oi) {
            if (row?.symbol !== pair) throw new Error('Binance 因子标的错配');
            const time =
              numeric(funding ? row.fundingTime : row.timestamp) / 1000;
            const value = numeric(
              funding ? row.fundingRate : row.sumOpenInterest,
            );
            if (oi && value < 0) throw new Error('Binance 持仓量无效');
            return { time, value };
          }
          if (!Array.isArray(row)) throw new Error('Binance K 线格式无效');
          const time = numeric(row[0]) / 1000;
          if (field === 'spot_close') {
            const value = numeric(row[4]);
            if (value <= 0) throw new Error('Binance 现货价格无效');
            return { time, value };
          }
          const value = numeric(row[9]),
            volume = numeric(row[5]);
          if (value < 0 || value > volume)
            throw new Error('Binance 主动买入量无效');
          return { time, value, volume };
        });
      },
      (rows) => rows.length > 0 && end < Date.now() / 1000 - 300,
    );
  }

  async enrichStrategy(
    bars: Bar[],
    config: { symbol: string; duration: number },
    inputs: readonly Field[],
    signal: AbortSignal,
    live = false,
    through = Infinity,
  ) {
    const period = config.duration;
    const source =
      period === 180 || (live && [300, 900, 1800].includes(period))
        ? 60
        : period;
    const selected = bars.filter(
      (b) => b.symbol === config.symbol && b.duration === source,
    );
    await this.enrich(
      selected,
      inputs,
      signal,
      Math.min(Date.now() / 1000, through),
      period,
    );
  }

  async enrich(
    bars: ResearchBar[],
    inputs: readonly Field[],
    signal: AbortSignal,
    now = Date.now() / 1000,
    targetDuration?: number,
  ) {
    if (!inputs.length) return;
    const groups = new Map<string, ResearchBar[]>();
    for (const bar of bars) {
      if (
        !/^BINANCE\.[A-Z0-9]+USDT(?:-PERP)?$/.test(bar.symbol) ||
        bar.time + bar.duration > now
      )
        continue;
      const key = bar.symbol + ':' + bar.duration;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(bar);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => a.time - b.time);
      const { symbol, duration } = group[0];
      if (!intervals.has(duration)) continue;
      for (const field of inputs) {
        if (
          field === 'open_interest' &&
          duration === 60 &&
          targetDuration &&
          targetDuration >= 300
        ) {
          const aligned = group
            .filter((b) => (b.time + 60) % targetDuration === 0)
            .map((b) => ({
              ...b,
              time: b.time + 60 - targetDuration,
              duration: targetDuration,
            }));
          await this.enrich(aligned, [field], signal, now);
          const values = new Map(
            aligned.map((b) => [b.time + targetDuration, b.open_interest]),
          );
          for (const b of group)
            if (values.has(b.time + 60))
              b.open_interest = values.get(b.time + 60);
          continue;
        }
        if (factorRequirements([field], factorMarket(symbol), duration).length)
          throw new Error(`${symbol} 当前市场或周期不支持 ${field}`);
        const funding = field === 'funding_rate',
          oi = field === 'open_interest';
        const step = funding ? 3600 : duration;
        // Fetch bounded windows even for sparse histories. Funding timestamps can include milliseconds.
        const windows = new Map<number, ResearchBar[]>();
        for (const bar of group) {
          const key = Math.floor((bar.time + duration) / (step * 450));
          if (!windows.has(key)) windows.set(key, []);
          windows.get(key)!.push(bar);
        }
        for (const entries of windows.values()) {
          signal.throwIfAborted();
          const first = entries[0].time,
            last = entries.at(-1)!.time;
          let start = funding
            ? first + duration - day
            : oi
              ? first + duration
              : first;
          const end = last + duration + (oi ? 1 : 0);
          if (oi)
            start = Math.max(
              start,
              Math.ceil(Date.now() / 1000) - 30 * day + 60,
            );
          if (start >= end) continue;
          const data = await this.page(field, symbol, duration, start, end);
          signal.throwIfAborted();
          const byTime = new Map(data.map((item) => [item.time, item]));
          const rates = funding
            ? [...data].sort((a, b) => a.time - b.time)
            : [];
          let i = 0;
          for (const bar of entries) {
            const close = bar.time + duration;
            while (i < rates.length && rates[i].time < close) i++;
            const item = funding
              ? rates[i - 1]
              : byTime.get(oi ? close : bar.time);
            if (!item || (funding && item.time < close - day)) continue;
            if (
              field === 'taker_buy' &&
              Math.abs(item.volume! - bar.volume) >
                Math.max(1e-10, bar.volume * 1e-8)
            )
              continue;
            bar[field] = item.value;
          }
        }
      }
    }
  }
}
