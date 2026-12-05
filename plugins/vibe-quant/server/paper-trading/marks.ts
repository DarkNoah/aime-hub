import type { Engine, Quote, OrderBook } from '../../shared.js';
import { shanghaiDay, type PaperMark } from '../../paper-trading.js';
import type { MarketStore } from '../clickhouse.js';

const positive = (value: number | null | undefined) =>
  value != null && Number.isFinite(value) && value > 0 ? value : null;

export function paperMark(
  engine: Engine,
  quote: Quote,
  book: OrderBook | undefined,
  now: number,
): PaperMark | undefined {
  const price = positive(quote.last);
  if (price === null || !Number.isFinite(quote.time) || quote.time <= 0) return;
  // TDX last prices carry a date only. Its actionable prices are the timestamped
  // observed bid/ask, and must belong to the current exchange day and session.
  if (engine === 'tdx') {
    const minute = Math.floor(((now + 8 * 3600) % 86400) / 60);
    const sessionEnd =
      minute >= 570 && minute < 690
        ? 690
        : minute >= 780 && minute < 900
          ? 900
          : 0;
    const current =
      book?.symbol === quote.symbol &&
      shanghaiDay(quote.time) === shanghaiDay(now) &&
      shanghaiDay(book.receivedAt) === shanghaiDay(now) &&
      book.receivedAt <= now &&
      sessionEnd > 0;
    const validUntil = current
      ? Math.min(
          book.receivedAt + 90,
          shanghaiDay(now) * 86400 - 8 * 3600 + sessionEnd * 60,
        )
      : 0;
    return {
      symbol: quote.symbol,
      price,
      time: quote.time,
      buy: positive(book?.askPrices[0]),
      sell: positive(book?.bidPrices[0]),
      executionTime: book?.receivedAt ?? 0,
      validUntil,
    };
  }
  return {
    symbol: quote.symbol,
    price,
    time: quote.time,
    buy: engine === 'binance' ? positive(quote.ask) : price,
    sell: engine === 'binance' ? positive(quote.bid) : price,
    executionTime: quote.time,
    validUntil: quote.time <= now + 2 ? quote.time + 90 : 0,
  };
}

export async function paperMarks(
  store: Pick<MarketStore, 'quotes' | 'orderBooks'>,
  engine: Engine,
  symbols: string[],
) {
  const [quotes, books] = await Promise.all([
    store.quotes(engine, symbols),
    engine === 'tdx' ? store.orderBooks(engine, symbols) : [],
  ]);
  const bySymbol = new Map(books.map((b) => [b.symbol, b]));
  const now = Date.now() / 1000;
  return quotes.flatMap(
    (quote) => paperMark(engine, quote, bySymbol.get(quote.symbol), now) ?? [],
  );
}
