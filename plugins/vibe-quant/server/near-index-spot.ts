import { TdxClient, type MinuteItem } from 'node-tdx-market';
import { ReadCache } from './read-cache.js';
import { midnight, withSignal } from './trades/types.js';

// node-tdx-market 0.2.1 adds the opening minute's price to every wire
// delta. History uses deltas from the PREVIOUS minute. Undo that base
// before accumulating, keeping prices in the library's integer units.
export function indexMinuteCloses(
  date: string,
  items: Pick<MinuteItem, 'price' | 'time'>[],
) {
  if (items.length !== 240) return;
  const day = midnight(date);
  const base = items[0].price;
  let price = base;
  const closes = new Map<number, number>();
  for (const [index, row] of items.entries()) {
    const minute = (index < 120 ? 570 : 660) + index;
    const end =
      String(Math.floor((minute + 1) / 60)).padStart(2, '0') +
      ':' +
      String((minute + 1) % 60).padStart(2, '0');
    if (row.time !== end) return;
    price += row.price - base;
    if (!Number.isSafeInteger(price) || price <= 0) return;
    closes.set(day + minute * 60, price / 1000);
  }
  return closes;
}

/** Historical index closes are a read-through aid to the near-month chart.
 * Never persist them as OHLC bars or use a historical page as a live quote. */
export class NearIndexSpotHistory {
  private readonly cache = new ReadCache<Map<number, number> | undefined>(
    3600_000,
    128,
  );
  private active = 0;
  constructor(private readonly host: string) {}
  async read(symbol: string, date: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!/^SSE\.(000300|000016|000852)$/.test(symbol)) return;
    const page = this.cache.read(
      symbol + date,
      async () => {
        if (this.active >= 4) return;
        const client = new TdxClient({
          host: this.host,
          autoReconnect: false,
          connectTimeout: 3500,
          requestTimeout: 4000,
        });
        client.on('error', () => {});
        this.active++;
        try {
          await client.connect();
          const result = await client.getHistoryMinute(
            'sh' + symbol.slice(4),
            Number(date.replaceAll('-', '')),
          );
          if (result.count === 240)
            return indexMinuteCloses(date, result.items);
        } finally {
          this.active--;
          client.destroy();
        }
      },
      Boolean,
    );
    try {
      return await withSignal(page, signal);
    } catch {
      signal.throwIfAborted();
      return;
    }
  }
}
