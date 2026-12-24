import { createHash } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import { paperLedger, paperTradable } from '../../paper-trading.js';
import { paperOrderMessages } from '../../paper-order-messages.js';
import { NEAR_PREFIX } from '../../shared.js';
import { monitorPaperEnabled } from '../../signal-types.js';
import { marketEngine } from '../market-engines.js';
import { mainFutureSymbol } from '../paper-trading/main-future.js';
import { symbolSchema } from '../symbols.js';
import { demoOrders } from '../paper-trading/migration.js';
import {
  accountFills,
  groups,
  paperOrderQuote,
  recordPaperOrder,
  TradeError,
  type PaperMarket,
} from '../paper-trading/orders.js';
import {
  readOptionMarket,
  waitForWebhookOption,
  WebhookOptionError,
} from '../paper-trading/webhook-option.js';
import type { StoredMonitor } from './store.js';

const executionSchema = z.object({
  id: z.string().min(1),
  order_id: z.string().optional(),
  symbol: symbolSchema,
  entry_signal: z.string().min(1),
  entry_time: z.number().finite(),
  observed: z.number().finite(),
  offset: z.enum(['open', 'close']),
  side: z.enum(['long', 'short']),
  quantity: z.number().positive(),
});
type Execution = z.infer<typeof executionSchema>;

export type MonitorQuotes = Map<
  string,
  Awaited<ReturnType<typeof paperOrderQuote>>
>;
const quoteRequest = z.object({
  order_id: z.string().min(1),
  symbol: symbolSchema,
  observed: z.number().finite(),
});

/** Keep the server's actual observation until this event's checkpoint. The
 * strategy process can reference an order but cannot supply a ledger price. */
export async function monitorOptionQuote(
  market: PaperMarket,
  observations: MonitorQuotes,
  request: unknown,
  signal: AbortSignal,
) {
  const { symbol, order_id, observed } = quoteRequest.parse(request);
  if (marketEngine(market.config, symbol) !== 'tqsdk') return null;
  try {
    return await waitForWebhookOption(signal, async (attempt) => {
      const observation = await readOptionMarket(attempt, () =>
        paperOrderQuote(market, 'tqsdk', symbol),
      );
      const { instrument, mark } = observation;
      const now = Date.now() / 1000;
      if (
        now - observed >= 60 ||
        observed > now + 2 ||
        instrument?.kind !== 'option' ||
        instrument.symbol !== symbol ||
        !paperTradable(instrument)
      )
        return null;
      if (!mark || now >= mark.validUntil)
        throw new WebhookOptionError(
          'OPTION_QUOTE_UNAVAILABLE',
          '缺少有效期权报价。',
        );
      observations.set(order_id, observation);
      return {
        price: mark.price,
        time: Math.max(now, observed, mark.executionTime),
      };
    });
  } catch (error) {
    if (error instanceof WebhookOptionError) return null;
    throw error;
  }
}

// The SDK persists its fill/trade sequence before delivery. Reuse the same
// UUID on retries, including when Binance Demo has yet to confirm the order.
function orderId(run: string, execution: Execution) {
  const digest = createHash('sha256')
    .update(JSON.stringify([run, execution.offset, execution.id]))
    .digest();
  digest[6] = (digest[6] & 15) | 0x80;
  digest[8] = (digest[8] & 63) | 0x80;
  const hex = digest.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

async function submit(
  tx: EntityManager,
  market: PaperMarket,
  row: StoredMonitor,
  account: string,
  name: string,
  execution: Execution,
  signal: AbortSignal,
  observations?: MonitorQuotes,
) {
  const id = orderId(row.id, execution);
  const lot = JSON.stringify([
    execution.symbol,
    execution.entry_signal,
    execution.entry_time,
  ]);
  const monitor = { id: row.id, name, lot };
  const owner = row.user_id;
  const [owned] = await tx.query(
    `SELECT id FROM ${groups} WHERE id=$1 AND user_id=$2 FOR UPDATE`,
    [account, owner],
  );
  if (!owned) throw new TradeError('PAPER_GROUP_MISSING', 404);
  signal.throwIfAborted();
  const now = Date.now() / 1000;
  if (now - execution.observed > 90 || execution.observed > now + 2)
    throw new TradeError('PAPER_SIGNAL_EXPIRED');
  const snapshot = execution.order_id
    ? observations?.get(execution.order_id)
    : undefined;
  const observation =
    snapshot?.mark?.symbol === execution.symbol ? snapshot : undefined;
  if (execution.offset === 'open') {
    const symbol = await mainFutureSymbol(
      market,
      execution.symbol,
      execution.symbol.startsWith(NEAR_PREFIX) ? now : undefined,
    );
    return recordPaperOrder(
      tx,
      market,
      owner,
      account,
      {
        id,
        symbol,
        engine: marketEngine(market.config, symbol),
        side: execution.side,
        quantity: execution.quantity,
      },
      { monitor },
      observation,
    );
  }
  const fills = await accountFills(tx, account);
  if (fills.some((fill) => fill.id === id)) return;
  const position = paperLedger(fills).positions.find(
    ({ entry }) =>
      entry.monitor?.id === monitor.id &&
      entry.monitor.lot === lot &&
      entry.side === execution.side,
  );
  // Replayed positions and lots already closed manually have nothing to sell.
  if (!position) {
    if (row.engine === 'binance') {
      const [opening] = await tx.query(
        `SELECT id FROM ${demoOrders} WHERE group_id=$1 AND state IN ('queued','sent')
         AND intent->'monitor'->>'id'=$2 AND intent->'monitor'->>'lot'=$3 AND intent->>'entryId' IS NULL LIMIT 1`,
        [account, row.id, lot],
      );
      if (opening)
        throw new Error('正在等待 Binance Demo 开仓确认，稍后重试平仓');
    }
    return;
  }
  return recordPaperOrder(
    tx,
    market,
    owner,
    account,
    {
      id,
      entryId: position.entry.id,
      quantity:
        execution.quantity < position.remaining
          ? execution.quantity
          : undefined,
    },
    { monitor },
    position.entry.symbol === execution.symbol ? observation : undefined,
  );
}

export async function executeMonitorOrders(
  db: DataSource,
  market: PaperMarket,
  row: StoredMonitor,
  name: string,
  orders: unknown,
  signal: AbortSignal,
  currentMonitor?: () => Promise<StoredMonitor>,
  observations?: MonitorQuotes,
) {
  const account = row.config.paper_account_id;
  if (!account || !monitorPaperEnabled(row.config)) return;
  const executions = z.array(executionSchema).parse(orders);
  let failure: string | undefined;
  for (const execution of executions) {
    signal.throwIfAborted();
    if (execution.observed <= (row.config.paper_trading_since ?? 0)) continue;
    try {
      const result = await db.transaction(async (tx) => {
        const order = await submit(
          tx,
          market,
          row,
          account,
          name,
          execution,
          signal,
          observations,
        );
        // A switch change while waiting for the account lock or quote must
        // roll back the local fill or Demo queue entry before it commits.
        if (order && currentMonitor) {
          const current = await currentMonitor();
          if (
            !current.enabled ||
            current.deleted ||
            !monitorPaperEnabled(current.config) ||
            current.config.paper_account_id !== account ||
            current.config.paper_trading_since !==
              row.config.paper_trading_since
          )
            throw new TradeError('MONITOR_TRADING_CHANGED');
        }
        signal.throwIfAborted();
        return order;
      });
      if (result && 'pending' in result) await market.demo!.finish(result);
    } catch (error) {
      if (!(error instanceof TradeError)) throw error;
      if (error.message === 'MONITOR_TRADING_CHANGED') return;
      failure = `${execution.symbol} 模拟${execution.offset === 'open' ? '开仓' : '平仓'}失败 · ${paperOrderMessages[error.message] ?? error.message}`;
    }
  }
  return failure;
}
