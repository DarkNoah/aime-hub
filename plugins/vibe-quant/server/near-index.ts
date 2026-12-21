import { NEAR_PREFIX } from '../shared.js';
import {
  createTradeCalendarLoader,
  type TradeCalendar,
} from './trades/calendar.js';
import { dateAt, midnight } from './trades/types.js';

const loadCalendar = createTradeCalendarLoader();
export type CalendarLoader = typeof loadCalendar;

// Stock index futures have daytime sessions only. The delivery session still
// belongs to the old contract, including when a holiday delays the third Friday.
export function nearIndexContract(
  symbol: string,
  date: string,
  calendar: TradeCalendar,
) {
  if (date < calendar.dates[0] || date > calendar.dates.at(-1)!) return;
  if (date !== calendar.dates.at(-1) && !calendar.resolve(date).trading)
    return null;
  const month = date.slice(0, 7);
  const fifteenth = new Date(month + '-15T00:00:00Z');
  const friday = month + '-' + (15 + ((5 - fifteenth.getUTCDay() + 7) % 7));
  let delivery = month;
  if (date > friday) {
    if (friday < calendar.dates[0]) return;
    const day = calendar.resolve(friday);
    if (day.trading || date > day.next) {
      fifteenth.setUTCMonth(fifteenth.getUTCMonth() + 1);
      delivery = fifteenth.toISOString().slice(0, 7);
    }
  }
  return symbol.slice(NEAR_PREFIX.length) + delivery.slice(2).replace('-', '');
}

export async function nearIndexResolver(
  symbol: string,
  underlying: string | undefined,
  signal: AbortSignal,
  now: number,
  load = loadCalendar,
) {
  const today = dateAt(now);
  const family = symbol.slice(NEAR_PREFIX.length);
  // The catalog can already show next month's contract after 18:00 on delivery day.
  const actual =
    underlying?.startsWith(family) &&
    /^\d{2}(0[1-9]|1[0-2])$/.test(underlying.slice(family.length)) &&
    now < midnight(today) + 18 * 3600
      ? underlying
      : undefined;
  const calendar = await load(signal).catch(() => {
    signal.throwIfAborted();
    return undefined;
  });
  const cache = new Map<string, string | null | undefined>();
  return (date: string) => {
    if (!cache.has(date)) {
      const mapped = calendar && nearIndexContract(symbol, date, calendar);
      // A stale or cross-product catalog entry cannot replace a verified roll.
      cache.set(
        date,
        date === today && actual && mapped === undefined ? actual : mapped,
      );
    }
    return cache.get(date);
  };
}
