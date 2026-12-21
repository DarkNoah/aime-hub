import { paperFutureProduct } from '../../paper-trading.js';
import { continuousFamily } from '../../shared.js';
import { marketEngine } from '../market-engines.js';
import { TradeError, type PaperMarket } from './orders.js';

export async function mainFutureSymbol(
  market: PaperMarket,
  symbol: string,
  time?: number,
) {
  const family = continuousFamily(symbol);
  if (family === undefined) return symbol;
  if (!paperFutureProduct(symbol)) throw new TradeError('PAPER_UNTRADEABLE');
  const [quote] = await market.store.quotes(
    marketEngine(market.config, symbol),
    [symbol],
  );
  const contract = quote?.underlying;
  if (
    !contract ||
    quote.symbol !== symbol ||
    contract.includes('@') ||
    paperFutureProduct(contract) !== paperFutureProduct(symbol) ||
    (time !== undefined && !(quote.time >= time - 90 && quote.time <= time + 2))
  )
    throw new TradeError('PAPER_UNTRADEABLE');
  return contract;
}
