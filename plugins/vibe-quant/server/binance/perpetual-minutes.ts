import { demoTransport } from '../paper-trading/binance-demo.js';
import { ReadCache } from '../read-cache.js';
import { isPerpetual } from '../../shared.js';
import type { Bar } from '../../shared.js';

type Minute = {
  time: number;
  mark_ohlc: number[];
  funding: [number, number, number][];
};
const block = 480 * 60;

/** Closed public mark candles and funding observations shared by replay and monitoring. */
export class PerpetualMinutes {
  private readonly cache = new ReadCache<Minute[]>(3_600_000, 128);

  constructor(private readonly transport: ReturnType<typeof demoTransport>) {}

  private async page(symbol: string, start: number, end: number) {
    const pair = symbol.slice('BINANCE.'.length, -'-PERP'.length);
    const query = async (path: string, interval?: string) => {
      const url = new URL('https://fapi.binance.com/fapi/v1/' + path);
      url.search = new URLSearchParams({
        symbol: pair,
        startTime: String(start * 1000),
        endTime: String(end * 1000 - 1),
        limit: '500',
        ...(interval ? { interval } : {}),
      }).toString();
      const response = await this.transport(url, 'GET', {});
      if (response.status !== 200)
        throw new Error(
          `Binance ${path} HTTP ${response.status} (${symbol}, ${start})`,
        );
      const data = JSON.parse(response.text);
      if (!Array.isArray(data)) throw new Error('Binance 永续结算行情格式错误');
      return data;
    };
    const [candles, rates] = await Promise.all([
      query('markPriceKlines', '1m'),
      query('fundingRate'),
    ]);
    if (rates.length >= 500) throw new Error('Binance 资金费数据超过单页上限');
    const minutes = new Map<number, Minute>();
    for (const row of candles) {
      const time = Number(row[0]) / 1000;
      const marks = row.slice(1, 5).map(Number);
      if (
        time % 60 ||
        time < start ||
        time >= end ||
        marks.length !== 4 ||
        !marks.every((p: number) => Number.isFinite(p) && p > 0)
      )
        throw new Error('Binance 标记价格无效');
      minutes.set(time, { time, mark_ohlc: marks, funding: [] });
    }
    for (const row of rates) {
      const time = Number(row.fundingTime) / 1000;
      const minute = minutes.get(Math.floor(time / 60) * 60);
      const rate = Number(row.fundingRate),
        mark = Number(row.markPrice);
      if (
        row.symbol !== pair ||
        !minute ||
        row.fundingRate == null ||
        !Number.isFinite(rate) ||
        !Number.isFinite(mark) ||
        mark <= 0
      )
        throw new Error(
          `Binance 资金费结算数据缺失或无效 (${symbol}, ${time})`,
        );
      minute.funding.push([time, rate, mark]);
    }
    return [...minutes.values()];
  }

  async read(symbol: string, start: number, end: number, signal?: AbortSignal) {
    if (
      !/^BINANCE\.[A-Z0-9]+USDT-PERP$/.test(symbol) ||
      start % 60 ||
      end % 60 ||
      end <= start ||
      end - start > block
    )
      throw new Error('无效的 Binance 永续分钟区间');
    const result: Minute[] = [];
    for (let cursor = start; cursor < end;) {
      signal?.throwIfAborted();
      const lower = Math.floor(cursor / block) * block;
      const closedThrough = Math.floor(Date.now() / 60000) * 60;
      const completeBlock = lower + block <= closedThrough;
      const first = completeBlock ? lower : cursor;
      const upper = completeBlock
        ? lower + block
        : Math.min(end, closedThrough);
      if (upper <= cursor) break;
      const rows = await this.cache.read(
        `${symbol}:${first}:${upper}`,
        () => this.page(symbol, first, upper),
        (rows) => rows.length === (upper - first) / 60,
      );
      result.push(
        ...rows.filter((row) => row.time >= cursor && row.time < end),
      );
      cursor = upper;
    }
    return result;
  }

  async enrich(bars: Bar[], end: number, signal: AbortSignal) {
    const groups = new Map<string, Bar[]>();
    for (const bar of bars) {
      if (
        bar.duration !== 60 ||
        bar.time + 60 > end ||
        !isPerpetual(bar.symbol)
      )
        continue;
      const key = bar.symbol + ':' + Math.floor(bar.time / block);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(bar);
    }
    for (const group of groups.values()) {
      const start = Math.min(...group.map((b) => b.time));
      const end = Math.max(...group.map((b) => b.time)) + 60;
      const rows = new Map(
        (await this.read(group[0].symbol, start, end, signal)).map((m) => [
          m.time,
          m,
        ]),
      );
      for (const bar of group) {
        const minute = rows.get(bar.time);
        if (!minute)
          throw new Error(`${bar.symbol} 缺少标记价格分钟 ${bar.time}`);
        Object.assign(bar, minute);
      }
    }
  }
}
