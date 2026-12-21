import {
  basisProduct,
  defaultBasisReferences,
  type BasisMinute,
} from '../rolling-basis.js';
import type { Engine } from '../shared.js';
import type { MarketStore } from './clickhouse.js';
import { createTradeCalendarLoader } from './trades/calendar.js';
import { DAY, dateAt, midnight } from './trades/types.js';

const loadCalendar = createTradeCalendarLoader();
type Close = NonNullable<BasisMinute['previousClose']>;

// At night the previous close belongs to the preceding daytime session,
// including Friday evening and Saturday morning before Monday's trading day.
function previousWeekday(date: string) {
  const day = new Date(date + 'T00:00:00Z').getUTCDay();
  return dateAt(midnight(date) - DAY * (day === 1 ? 3 : day === 0 ? 2 : 1));
}

export async function attachBasisPreviousClose(
  points: BasisMinute[],
  store: MarketStore,
  engine: Engine,
  spot: string,
  signal: AbortSignal,
  calendar = loadCalendar,
  spotEngine = engine,
  near?: {
    symbol: string;
    contract: (date: string) => string | null | undefined;
  },
) {
  const groups = new Map<string, { date: string; rows: BasisMinute[] }>();
  for (const p of points) {
    const date = dateAt(p.time + 6 * 3600);
    const key = p.contract + '/' + date;
    let group = groups.get(key);
    if (!group) {
      group = { date, rows: [] };
      groups.set(key, group);
    }
    group.rows.push(p);
  }
  const quotes = new Map<string, Promise<number | undefined>>();
  function closePrice(symbol: string, date: string, closingMinute?: number) {
    const key = [symbol, date, closingMinute].join('/');
    let task = quotes.get(key);
    if (!task) {
      task = (async () => {
        const day = midnight(date);
        // Some archive jobs retain only minute bars. Never substitute an earlier
        // intraday observation for a missing closing candle.
        const exact = async (duration: number, stamp: number) => {
          signal.throwIfAborted();
          const [bar] = await store.bars(
            symbol === spot ? spotEngine : engine,
            symbol,
            duration,
            {
              after: stamp - 1,
              before: stamp + 1,
              limit: 1,
              rebuildTicks: false,
            },
          );
          return bar?.time === stamp && Number.isFinite(bar.close)
            ? bar.close
            : undefined;
        };
        if (closingMinute !== undefined) {
          const price = await exact(60, day + closingMinute * 60);
          if (price !== undefined) return price;
        }
        return exact(86400, day);
      })();
      quotes.set(key, task);
    }
    return task;
  }

  await Promise.all(
    [...groups.values()].map(async ({ date, rows }) => {
      const contract = rows[0].contract;
      const product = basisProduct(contract) ?? '';
      const closeMinute =
        product in defaultBasisReferences ||
        /^(SHFE|DCE|INE|CZCE|GFEX)\./.test(product)
          ? 14 * 60 + 59
          : undefined;
      const read = async (previous: string): Promise<Close | undefined> => {
        const [storedCash, actual] = await Promise.all([
          closePrice(spot, previous, closeMinute),
          closePrice(contract, previous, closeMinute),
        ]);
        // Never substitute the expiring leg's close on the first day after a roll.
        const future =
          actual ??
          (near?.contract(previous) === contract
            ? await closePrice(near.symbol, previous, closeMinute)
            : undefined);
        if (future === undefined) return;
        const cash =
          storedCash ??
          (near && near.contract(previous)
            ? (await store.nearIndexSpot?.read(spot, previous, signal))?.get(
                midnight(previous) + 899 * 60,
              )
            : undefined);
        if (cash === undefined || cash <= 0) return;
        const basis = cash - future;
        return { date: previous, basis, rate: (basis / cash) * 100 };
      };
      const candidate = previousWeekday(date);
      let close = await read(candidate);
      if (!close) {
        // A missing weekday can be a holiday or a data gap. Only an exchange
        // calendar can authorize looking further back than that weekday.
        let previous: string | undefined;
        try {
          const days = await calendar(signal);
          previous =
            date === days.dates.at(-1)
              ? days.dates.at(-2)
              : days.resolve(date).previous;
        } catch {
          signal.throwIfAborted();
        }
        if (previous && previous !== candidate) close = await read(previous);
      }
      if (close) for (const row of rows) row.previousClose = close;
    }),
  );
}
