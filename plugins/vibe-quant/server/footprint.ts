import { z } from 'zod';
import {
  continuousFamily,
  CHART_DURATIONS,
  MONTH_DURATION,
} from '../shared.js';
import {
  FOOTPRINT_MAX_BARS,
  FOOTPRINT_WINDOW,
  type FootprintData,
  type FootprintLevel,
} from '../footprint.js';
import { replayBarEnd } from '../replay-types.js';
import { ClickHouseError, type ClickHouseClient } from './clickhouse-client.js';
import { readContractSpans } from './contract-spans.js';
import {
  createTradeCalendarLoader,
  type TradeCalendar,
} from './trades/calendar.js';
import type { TradeReader } from './trades/service.js';
import { tradeInstrument } from './trades/symbols.js';
import { DAY, dateAt, midnight, TradeDataError } from './trades/types.js';

export const footprintQuery = z
  .object({
    duration: z.number().refine((d) => CHART_DURATIONS.some((v) => v === d)),
    ends: z
      .array(z.number().int().positive().max(4102444800))
      .max(FOOTPRINT_MAX_BARS)
      .optional(),
    starts: z
      .array(z.number().int().positive().max(4102444800))
      .min(1)
      .max(FOOTPRINT_MAX_BARS),
  })
  .refine(
    ({ starts, duration, ends }) =>
      (!ends ||
        (duration < DAY &&
          ends.length === starts.length &&
          ends.every(
            (end, i) => end > starts[i] && end <= starts[i] + duration,
          ))) &&
      starts.at(-1)! - starts[0] <= FOOTPRINT_WINDOW &&
      (duration !== MONTH_DURATION || starts.length === 1) &&
      starts.every((t, i) => !i || t > starts[i - 1]),
  );
type Window = { start: number; end: number };
const loadCalendar = createTradeCalendarLoader();

// Long candles use the exchange trading date. A Friday night session can be
// part of Monday's daily candle or even the next month's candle.
function sessions(
  time: number,
  duration: number,
  night: number,
  calendar?: TradeCalendar,
): Window[] {
  if (duration < DAY) return [{ start: time, end: time + duration }];
  const date = dateAt(time);
  const dates =
    duration === MONTH_DURATION
      ? calendar!.dates.filter((d) => d.startsWith(date.slice(0, 7)))
      : [date];
  const windows: Window[] = [];
  for (const day of dates) {
    if (night) {
      const previous = calendar!.resolve(day).previous;
      if (!previous) throw new TradeDataError('缺少夜盘对应的上一交易日。');
      // The evening before an exchange holiday has no night session.
      let nextWeekday = midnight(previous) + DAY;
      while (
        [0, 6].includes(new Date((nextWeekday + 8 * 3600) * 1000).getUTCDay())
      )
        nextWeekday += DAY;
      if (dateAt(nextWeekday) === day) {
        const start = midnight(previous) + 21 * 3600;
        windows.push({ start, end: start + night * 60 + 1 });
      }
    }
    // Include opening auctions and the last print at the close.
    windows.push({
      start: midnight(day) + 6 * 3600,
      end: midnight(day) + 16 * 3600,
    });
  }
  return windows;
}

export async function readFootprint(
  client: ClickHouseClient,
  symbol: string,
  starts: readonly number[],
  duration: number,
  trades: TradeReader,
  signal: AbortSignal,
  asOf = Date.now() / 1000,
  calendarLoader = loadCalendar,
  ends?: readonly number[],
): Promise<FootprintData> {
  const empty = (warning: string): FootprintData => ({
    bars: [],
    warnings: [warning],
  });
  const family = continuousFamily(symbol);
  const continuous = !!family;
  const warnings = new Set<string>();
  const sums = starts.map(() => new Map<number, FootprintLevel>());
  const missing = new Set<number>();
  type Slice = Window & { index: number; mapping?: Window };
  const jobs = new Map<
    string,
    { symbol: string; date: string; slices: Slice[] }
  >();
  try {
    signal.throwIfAborted();
    const concrete = continuous ? undefined : tradeInstrument(symbol);
    const calendar =
      duration === MONTH_DURATION ||
      (duration === DAY && (!concrete || concrete.nightMinutes))
        ? await calendarLoader(signal)
        : undefined;
    const from = starts[0];
    const firstDay = dateAt(from);
    const fromDate = calendar?.resolve(firstDay).previous ?? firstDay;
    const end = Math.min(asOf, replayBarEnd(starts.at(-1)!, duration));
    const spans = continuous
      ? await readContractSpans(
          client,
          symbol,
          duration >= DAY ? midnight(fromDate) : from,
          end,
        )
      : [];
    const validContract = (s: string) =>
      !!family && s.startsWith(family) && /^\d+$/.test(s.slice(family.length));
    const sampleContract =
      concrete?.symbol ??
      spans.find((s) => validContract(s.underlying))?.underlying;
    if (!sampleContract) return empty('当前区间缺少历史合约映射。');
    const night = (concrete ?? tradeInstrument(sampleContract)).nightMinutes;
    for (const [index, time] of starts.entries()) {
      const ranges = sessions(time, duration, night, calendar)
        .map((w) => ({
          start: w.start,
          end: Math.min(
            w.end,
            ends?.[index] ?? Infinity,
            asOf,
            duration < DAY ? (starts[index + 1] ?? Infinity) : Infinity,
          ),
        }))
        .filter((w) => w.end > w.start);
      if (!ranges.length) continue;
      const first = ranges[0].start,
        last = ranges.at(-1)!.end;
      // Neighboring chart candles can straddle a roll. Never mix contracts.
      const matching = continuous
        ? spans.filter((s) => s.to >= first && s.from < last)
        : [];
      const run = matching.length === 1 ? matching[0] : undefined;
      if (
        continuous &&
        (!run ||
          !validContract(run.underlying) ||
          (duration < DAY &&
            (run.from > first || run.to < Math.ceil(last) - 1)))
      ) {
        warnings.add('部分 K 线缺少连续合约映射或跨越换月。');
        continue;
      }
      const contract = run?.underlying ?? symbol;
      for (const range of ranges) {
        for (
          let day = midnight(dateAt(range.start));
          day < range.end;
          day += DAY
        ) {
          const date = dateAt(day),
            key = contract + '|' + date;
          const job = jobs.get(key) ?? { symbol: contract, date, slices: [] };
          job.slices.push({
            index,
            mapping: run ? { start: run.from, end: run.to } : undefined,
            start: Math.max(range.start, day),
            end: Math.min(range.end, day + DAY),
          });
          jobs.set(key, job);
        }
      }
    }
    for (const job of jobs.values()) {
      signal.throwIfAborted();
      const { slices } = job;
      slices.sort((a, b) => a.start - b.start);
      try {
        const day = await trades.readDay(job.symbol, job.date, signal);
        for (const s of slices) {
          if (!day.isFinal && day.fetchedAt < s.end) {
            if (dateAt(asOf) === job.date && day.fetchedAt >= s.start)
              warnings.add('当前 K 线显示最近一次分笔快照。');
            else missing.add(s.index);
          }
        }
        let i = 0;
        // TradeReader returns a chronologically sorted day, preserving duplicate prints.
        for (const trade of day.trades) {
          while (i < slices.length && trade.time >= slices[i].end) i++;
          if (i === slices.length) break;
          const s = slices[i];
          if (trade.time < s.start || missing.has(s.index)) continue;
          if (
            s.mapping &&
            (trade.time < s.mapping.start || trade.time > s.mapping.end)
          ) {
            missing.add(s.index);
            warnings.add('部分 K 线的分笔时间超出连续合约映射。');
            continue;
          }
          const levels = sums[s.index];
          const level = levels.get(trade.price) ?? {
            price: trade.price,
            sell: 0,
            buy: 0,
            unknown: 0,
          };
          level[trade.side] += trade.size;
          levels.set(trade.price, level);
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ClickHouseError) throw error;
        for (const s of slices) missing.add(s.index);
        warnings.add('部分日期缺少通达信分笔，相关 K 线留空。');
      }
    }
    if (missing.size) warnings.add('分笔或合约映射覆盖不完整的 K 线已跳过。');
    const bars = starts.flatMap((time, index) =>
      missing.has(index) || !sums[index].size
        ? []
        : [
            {
              time,
              levels: [...sums[index].values()].sort(
                (a, b) => a.price - b.price,
              ),
            },
          ],
    );
    if (!bars.length && !warnings.size)
      warnings.add('当前区间暂无通达信分笔。');
    return { bars, warnings: [...warnings] };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TradeDataError) return empty(error.message);
    throw error;
  }
}
