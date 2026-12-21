"""Convert only newly matched live executions, before history compaction."""
from decimal import Decimal


def paper_orders(broker, available_at=None):
    orders = []
    trades = iter(broker.trades)
    for fill in broker.fills:
        symbol = fill['symbol']
        observed = available_at if available_at is not None else fill['time']
        quote_order = {'order_id': fill['order_id']} if getattr(broker, 'option_quote', None) else {}
        if fill['offset'] == 'open':
            orders.append({
                'id': fill['id'], 'symbol': symbol, 'observed': observed, **quote_order,
                'entry_signal': fill['signal_id'], 'entry_time': fill['time'],
                'side': 'long' if fill['quantity'] > 0 else 'short',
                'quantity': abs(fill['quantity']), 'offset': 'open',
            })
            continue
        # A single TqSim fill can settle several lots. Each trade retains the
        # original signal and time even for risk exits and partial closes.
        remaining = abs(Decimal(str(fill['quantity'])))
        while remaining > 0:
            trade = next(trades)
            if trade['symbol'] != symbol or trade['exit_signal_id'] != fill['signal_id']:
                raise ValueError('策略平仓成交与持仓记录不匹配')
            orders.append({
                'id': trade['id'], 'symbol': symbol, 'observed': observed, **quote_order,
                'entry_signal': trade['entry_signal_id'], 'entry_time': trade['entry_time'],
                'side': trade['side'], 'quantity': trade['quantity'], 'offset': 'close',
            })
            remaining -= Decimal(str(trade['quantity']))
    return orders
