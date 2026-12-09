import { paperFutureProduct } from '../../paper-trading.js';
import { marketEngine } from '../market-engines.js';
import { TradeError, type PaperMarket } from './orders.js';

export async function mainFutureSymbol(
  market: PaperMarket,
  symbol: string,
  time?: number,
) {
  if (!symbol.startsWith('KQ.m@')) return symbol;
  const [quote] = await market.store.quotes(
    marketEngine(market.config, symbol),
    [symbol],
  );
  const contract = quote?.underlying;
  if (
    !contract ||
    contract.startsWith('KQ.') ||
    !paperFutureProduct(symbol) ||
    paperFutureProduct(contract) !== paperFutureProduct(symbol) ||
    (time !== undefined && !(quote.time >= time - 90 && quote.time <= time + 2))
  )
    throw new TradeError('PAPER_UNTRADEABLE');
  return contract;
}
