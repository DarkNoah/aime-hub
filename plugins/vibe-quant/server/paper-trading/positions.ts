import type { DemoBroker } from './demo-broker.js';
import type { EntityManager } from 'typeorm';
import {
  availablePaperCash,
  paperLedger,
  valuePaperPositions,
  type PaperMark,
} from '../../paper-trading.js';
import type { Engine } from '../../shared.js';
import { paperAccounts } from './accounts.js';
import { paperMark } from './marks.js';
import { accountFills, TradeError, type PaperMarket } from './orders.js';

export async function readPaperPositions(
  db: Pick<EntityManager, 'query'>,
  store: Pick<PaperMarket['store'], 'quotes'>,
  owner: string,
  groupId?: string,
  signal?: AbortSignal,
  demo?: DemoBroker,
) {
  const { groups, selectedGroupId } = await paperAccounts(db, owner, groupId);
  const account = groups.find((g) => g.id === selectedGroupId) ?? groups[0];
  if (!account) throw new TradeError('PAPER_GROUP_MISSING', 404);
  signal?.throwIfAborted();
  const fills = await accountFills(db, account.id);
  const ledger = paperLedger(fills);
  const symbols = new Map<Engine, Set<string>>();
  for (const { entry } of ledger.positions) {
    let held = symbols.get(entry.engine);
    if (!held) symbols.set(entry.engine, (held = new Set()));
    held.add(entry.symbol);
  }
  const marks = new Map<Engine, Map<string, PaperMark>>();
  const unavailable: Engine[] = [];
  await Promise.all(
    Array.from(symbols, async ([engine, held]) => {
      signal?.throwIfAborted();
      try {
        if (
          account.settings.execution === 'binance-demo' &&
          demo &&
          engine === 'binance'
        ) {
          const current = await demo.marks([...held]);
          marks.set(engine, new Map(current.map((m) => [m.symbol, m])));
          return;
        }
        const quotes = await store.quotes(engine, [...held]);
        const bySymbol = new Map<string, PaperMark>();
        const now = Date.now() / 1000;
        for (const quote of quotes) {
          const mark = paperMark(engine, quote, undefined, now);
          if (mark) bySymbol.set(quote.symbol, mark);
        }
        marks.set(engine, bySymbol);
      } catch {
        unavailable.push(engine);
      }
    }),
  );
  signal?.throwIfAborted();
  const { valued, floating, total } = valuePaperPositions(ledger, (entry) =>
    marks.get(entry.engine)?.get(entry.symbol),
  );
  const capital = account.settings.initialCapital;
  const connected = account.settings.execution === 'binance-demo';
  const commissions = new Map<string, number>();
  if (connected)
    for (const fill of fills)
      for (const fee of fill.commissions ?? []) {
        commissions.set(
          fee.asset,
          (commissions.get(fee.asset) ?? 0) + fee.amount,
        );
      }
  const snapshot =
    connected && demo ? await demo.snapshot(owner, account.id) : undefined;
  return {
    group_id: account.id,
    group_name: account.name,
    account_type: account.settings.accountType ?? 'domestic',
    currency: account.settings.accountType === 'crypto' ? 'USDT' : 'CNY',
    ...(connected && {
      execution: 'binance-demo',
      exchange: snapshot,
      commissions: [...commissions].map(([asset, amount]) => ({
        asset,
        amount,
      })),
      pnl_scope:
        '批次盈亏按成交计算，USDT 费用含基础币手续费的成交价折算。其他币种手续费见 commissions，资金费和交易所调仓见钱包。',
      positions_scope:
        '本应用已记录的成交批次；交易所当前资产和持仓见 exchange.wallet',
    }),
    initial_capital: connected ? null : capital,
    available_cash: connected ? null : availablePaperCash(capital, ledger),
    equity: connected || total === null ? null : capital + total,
    fees: ledger.fees,
    realized_pnl: ledger.realized,
    unrealized_pnl: floating,
    total_pnl: total,
    return_pct: connected || total === null ? null : (total / capital) * 100,
    unavailable_quote_engines: unavailable,
    positions: valued.map(({ entry, position, mark, pnl, returnRate }) => ({
      entry_id: entry.id,
      symbol: entry.symbol,
      name: entry.name,
      engine: entry.engine,
      kind: entry.kind,
      side: entry.side,
      strategy_name: entry.monitor?.name ?? entry.strategyName ?? null,
      quantity: position.remaining,
      ...(entry.leverage && { leverage: entry.leverage }),
      multiplier: position.cost.multiplier,
      entry_price: position.cost.entryPrice,
      entry_time: entry.time,
      latest_price: mark?.price ?? null,
      quote_time: mark?.time ?? null,
      unrealized_pnl: pnl,
      return_pct: returnRate === null ? null : returnRate * 100,
    })),
  };
}
