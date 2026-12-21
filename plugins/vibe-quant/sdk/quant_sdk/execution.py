"""A deterministic paper broker. No exchange/broker credentials or real orders."""
from dataclasses import asdict, dataclass
from math import ceil, floor
from typing import Callable

from .data import DataView
from .models import Bar, Instrument, Quote, RunConfig
from .protection import ProtectionBook, trigger
from .risk import exit_terms
from . import crypto


@dataclass
class Lot:
    symbol: str
    quantity: int | float
    entry_price: float
    basis: float
    entry_time: float
    trading_day: str
    entry_fee: float
    signal_id: str
    chart_symbol: str | None = None
    chart_entry_price: float | None = None
    leverage: int | None = None
    funding: float = 0.0


@dataclass
class Order:
    id: str
    symbol: str
    target: int | float
    submitted_at: float
    signal_id: str
    status: str = 'pending'
    reason: str = ''
    exit_reason: str = 'strategy_signal'
    risk_entry_signal_id: str | None = None
    risk_level_id: str | None = None
    trigger_price: float | None = None
    trigger_time: float | None = None
    trigger_bar_time: float | None = None
    trigger_time_precision: str | None = None
    exit_note: str = ''
    pnl_override: float | None = None
    risk_remaining_quantity: int | float = 0
    risk_allocated_pnl: float = 0.0

    immediate_entry: bool = False
    leverage: int | None = None
    exchange_validated: bool = False

    def report(self):
        value = asdict(self)
        value.pop('exchange_validated')
        if self.leverage is None:
            value.pop('leverage')
        return value

    def allocate_pnl(self, size: int | float) -> float | None:
        """Allocate the entry's net override once across its protective closing fills."""
        if self.pnl_override is None:
            return None
        if not 0 < size <= self.risk_remaining_quantity:
            raise ValueError('Closing fill exceeds the remaining protected quantity')
        remaining = self.pnl_override - self.risk_allocated_pnl
        amount = remaining if size == self.risk_remaining_quantity else remaining * (size / self.risk_remaining_quantity)
        self.risk_remaining_quantity = crypto.add_quantity(self.risk_remaining_quantity, -size)
        self.risk_allocated_pnl += amount
        return amount


class PaperBroker:
    def __init__(self, data: DataView, config: RunConfig, notify: Callable, risk_signal: Callable):
        self.data, self.config, self.notify = data, config, notify
        self.points = config.pnl_mode == 'points'
        self.cash = 0.0 if self.points else config.initial_cash
        self.lots: list[Lot] = []
        self.orders: list[Order] = []
        self.fills: list[dict] = []
        self.trades: list[dict] = []
        self.fill_sequence = self.trade_sequence = 0
        self.marks: dict[str, float] = {}
        self.trading_day = ''
        self.protection = ProtectionBook()
        self.risk_signal = risk_signal
        # Installed only after the hosted monitor completes historical recovery.
        self.option_quote: Callable[[Order, str, float], Quote | None] | None = None
        self.perpetual_minutes = {}
        self.funding_total = 0.0

    def position(self, symbol: str) -> int | float:
        result = 0
        for lot in self.lots:
            if lot.symbol == symbol:
                result = crypto.add_quantity(result, lot.quantity)
        return result

    def account(self) -> dict:
        stock_value = unrealized = margin = isolated_pnl = isolated_funding = 0.0
        for lot in self.lots:
            item = self.data.instrument(lot.symbol)
            price = self.marks.get(lot.symbol, lot.basis)
            if self.points:
                unrealized += (price - lot.basis) * lot.quantity
            elif item.cash_asset:
                stock_value += price * lot.quantity * item.multiplier
            elif item.perpetual and not self.points:
                pnl = (price - lot.basis) * lot.quantity
                unrealized += pnl
                isolated_pnl += pnl
                isolated_funding += lot.funding
                margin += abs(lot.entry_price * lot.quantity) / lot.leverage
            else:
                unrealized += (price - lot.basis) * lot.quantity * item.multiplier
                margin += abs(price * lot.quantity * item.multiplier) * item.margin_rate
        return {'cash': self.cash, 'equity': self.cash + stock_value + unrealized,
                'margin': margin, 'available': self.cash + unrealized - isolated_pnl - isolated_funding - margin,
                **({'funding_total': self.funding_total} if self.perpetual_minutes else {}),
                'positions': {symbol: self.position(symbol) for symbol in sorted({lot.symbol for lot in self.lots})}}

    def begin_day(self, day: str) -> None:
        if self.trading_day and day < self.trading_day:
            raise ValueError('Trading days must not move backwards')
        if self.trading_day and day != self.trading_day:
            # Close-mark settlement proxy; the model is recorded in run metadata.
            for lot in self.lots:
                item = self.data.instrument(lot.symbol)
                if item.kind == 'future':
                    price = self.marks.get(lot.symbol, lot.basis)
                    self.cash += (price - lot.basis) * lot.quantity * (1 if self.points else item.multiplier)
                    lot.basis = price
        self.trading_day = day

    def validate_target(self, symbol: str, target: int | float, *, leverage=None) -> None:
        item = self.data.instrument(symbol)
        if item.kind == 'crypto' and item.tradable and not self.points:
            crypto.validate_order(item, target, self.position(symbol), leverage, self.lots)
            return
        if leverage is not None:
            raise ValueError('leverage requires a tradable perpetual')
        if not isinstance(target, int) or isinstance(target, bool):
            raise ValueError('Target position must be an integer')
        if not self.points and (not item.tradable or item.kind == 'continuous'):
            raise ValueError('Orders require a tradable, actual instrument')
        if not self.points and item.kind in ('stock', 'option') and target < 0:
            raise ValueError('Uncovered short selling is unsupported')

    def target_position(self, symbol: str, target: int | float, *, now: float, signal_id: str, reason: str = '',
                        immediate_entry: bool = False, risk_level_id: str | None = None, exit_note: str = '', leverage=None) -> str:
        self.validate_target(symbol, target, leverage=leverage)
        if self.points:
            target = (target > 0) - (target < 0)
        order_id = f'{signal_id}:{symbol}:{target}'
        if any(order.id == order_id for order in self.orders):
            return order_id
        for pending in self.orders:
            if pending.symbol == symbol and pending.status == 'pending' and not pending.risk_entry_signal_id:
                self._status(pending, 'cancelled', 'replaced')
        order = Order(order_id, symbol, target, now, signal_id, exit_reason=reason or 'strategy_signal',
                      immediate_entry=immediate_entry, risk_level_id=risk_level_id, exit_note=exit_note)
        if not self.points and self.data.instrument(symbol).perpetual:
            existing = next((l for l in self.lots if l.symbol == symbol and l.quantity * target > 0), None)
            order.leverage = leverage or (existing.leverage if existing else self.data.instrument(symbol).default_leverage)
        self.orders.append(order)
        if any(o.symbol == symbol and o.status == 'pending' and o.risk_entry_signal_id
               and any(lot.signal_id == o.risk_entry_signal_id for lot in self.lots) for o in self.orders):
            self._status(order, 'rejected', 'RISK_EXIT_PENDING')
        elif target == self.position(symbol):
            self._status(order, 'filled', 'already_at_target')
        else:
            self.notify('order', order.report())
        return order_id

    def cancel(self, order_id: str) -> None:
        for order in self.orders:
            if order.id == order_id and order.status == 'pending':
                self._status(order, 'cancelled', 'user_cancelled')

    def cancel_all(self, reason: str) -> None:
        for order in self.orders:
            if order.status == 'pending':
                self._status(order, 'cancelled', reason)

    def _status(self, order: Order, status: str, reason: str = '') -> None:
        order.status, order.reason = status, reason
        self.notify('order', order.report())

    def _execution_fee(self, item: Instrument, quantity: int | float, price: float, *, closing_today: bool = False) -> float:
        if self.points:
            return abs(quantity) * self.config.point_cost
        return self._fee(item, quantity, price, closing_today=closing_today)

    @staticmethod
    def _fee(item: Instrument, quantity: int | float, price: float, *, closing_today: bool = False) -> float:
        fee = item.fees
        per_unit = fee.close_today_per_unit if closing_today and fee.close_today_per_unit is not None else fee.per_unit
        rate = fee.close_today_rate if closing_today and fee.close_today_rate is not None else fee.rate
        notional = abs(quantity * price * item.multiplier)
        commission = 0.0
        if fee.mode in ('fixed', 'combined'):
            commission += abs(quantity) * per_unit
        if fee.mode in ('rate', 'combined'):
            commission += notional * rate
        return max(fee.minimum, commission) + (notional * fee.sell_tax_rate if quantity < 0 else 0)

    def _price(self, item, base, direction):
        if item.kind == 'crypto' and not self.points:
            return crypto.tick_price(base, direction, self.config.slippage_ticks, item.price_tick)
        raw = base + direction * self.config.slippage_ticks * item.price_tick
        ticks = ceil(raw / item.price_tick - 1e-8) if direction > 0 else floor(raw / item.price_tick + 1e-8)
        return ticks * item.price_tick

    def _open_lot(self, order, observation, signed, price):
        item = self.data.instrument(order.symbol)
        fee = self._execution_fee(item, signed, price)
        required = price * abs(signed) * item.multiplier * (item.margin_rate if item.kind == 'future' else 1)
        if item.perpetual and not self.points:
            required = price * abs(signed) / order.leverage
        else:
            self.marks[order.symbol] = price
        if not self.points and self.account()['available'] + 1e-8 < required + fee:
            self._status(order, 'rejected', 'INSUFFICIENT_FUNDS')
            return False
        self.cash -= fee + (price * signed * item.multiplier if item.cash_asset and not self.points else 0)
        self.lots.append(Lot(order.symbol, signed, price, price, observation.time, observation.trading_day,
                             fee, order.signal_id, leverage=order.leverage))
        self._fill(order, signed, price, fee, observation, 'open')
        return True

    def match_live_option(self, order_id: str, day: str):
        """Apply the hosted market observation to a routed one-lot order, without a synthetic bar."""
        order = next(o for o in reversed(self.orders) if o.id == order_id)
        if not self.option_quote or order.status != 'pending':
            return
        item = self.data.instrument(order.symbol)
        if item.kind != 'option' or order.target not in (0, 1):
            raise ValueError('Expected a routed option order')
        quote = self.option_quote(order, day, self.data.now)
        price = 0
        if (quote and quote.symbol == order.symbol and quote.trading_day == day and quote.time >= self.data.now
                and quote.last is not None and quote.last > 0):
            price = self._price(item, quote.last, 1 if order.target else -1)
        if price <= 0:
            self._status(order, 'pending' if order.risk_entry_signal_id else 'rejected', 'OPTION_QUOTE_UNAVAILABLE')
            return
        if order.target:
            if not self._open_lot(order, quote, 1, price):
                return
        else:
            for lot in list(self.lots):
                if lot.symbol == order.symbol and (not order.risk_entry_signal_id or lot.signal_id == order.risk_entry_signal_id):
                    self._close_lot(order, lot, abs(lot.quantity), price, quote, quote.time, 'quote')
        self.marks[order.symbol] = quote.last
        self._status(order, 'filled')

    def on_bar(self, bar: Bar) -> None:
        item = self.data.instrument(bar.symbol)
        if not bar.is_final or (not self.points and not item.tradable) or bar.duration != self.config.execution_duration:
            return
        # Every order for this instrument shares the same bar-volume budget.
        budget = float('inf') if self.points else floor(bar.volume * self.config.participation_rate)
        crypto_execution = item.kind == 'crypto' and not self.points
        if crypto_execution:
            budget = crypto.step_budget(bar.volume, self.config.participation_rate, item.crypto_rules['step'])
            if item.perpetual and not self.points:
                if not crypto.begin_perpetual_minute(self, item, bar):
                    return
                crypto.liquidate(self, item, bar, at_open=True)
        entries = {lot.signal_id for lot in self.lots if lot.symbol == bar.symbol}
        entries.update(o.signal_id for o in self.orders if o.symbol == bar.symbol and o.status == 'pending')
        levels = self.protection.at_open(bar.time, entries)
        # Already-triggered remainder is a market close; a later level update
        # cannot cancel a risk exit that is waiting on volume or T+1.
        for order in list(self.orders):
            if (order.symbol == bar.symbol and order.risk_entry_signal_id and order.status == 'pending'
                    and order.submitted_at <= bar.time):
                budget = self._protective_fill(order, bar, budget, bar.open, bar.time, 'open')
        budget = self._risk_exits(bar, levels, budget, open_only=True)
        for order in list(self.orders):
            if (order.symbol != bar.symbol or order.status != 'pending' or bar.time < order.submitted_at
                    or order.risk_entry_signal_id):
                continue
            if order.immediate_entry and (bar.time != ceil(order.submitted_at / 60) * 60 or budget < 1):
                self._status(order, 'rejected', 'OPTION_ENTRY_NO_LIQUIDITY')
                continue
            if budget <= 0:
                continue
            delta = crypto.add_quantity(order.target, -self.position(bar.symbol))
            if not delta:
                self._status(order, 'filled')
                continue
            direction = 1 if delta > 0 else -1
            price = self._price(item, bar.open, direction)
            if price <= 0 or not bar.low <= price <= bar.high:
                if order.immediate_entry:
                    self._status(order, 'rejected', 'OPTION_ENTRY_NO_FILL')
                continue
            if crypto_execution and not order.exchange_validated:
                reduce_only = order.target * delta <= 0 and abs(delta) <= abs(self.position(bar.symbol))
                reason = crypto.order_limit(item, abs(delta), price, reduce_only)
                if reason:
                    self._status(order, 'rejected', reason)
                    continue
                order.exchange_validated = True
            remaining = min(abs(delta), budget)
            # Close FIFO first. A target reversal becomes a close and then an open.
            for lot in list(self.lots):
                if remaining == 0:
                    break
                if lot.symbol != bar.symbol or lot.quantity * direction >= 0:
                    continue
                if not self.points and item.t_plus_one and lot.trading_day == bar.trading_day:
                    self._status(order, 'rejected', 'T_PLUS_ONE')
                    break
                size = min(abs(lot.quantity), remaining)
                self._close_lot(order, lot, size, price, bar, bar.time, 'open')
                remaining = crypto.add_quantity(remaining, -size)
                budget = crypto.add_quantity(budget, -size) if item.kind == 'crypto' and not self.points else budget - size
            if order.status != 'pending':
                continue
            if remaining:
                size = remaining if self.points or item.kind == 'crypto' else remaining // item.lot_size * item.lot_size
                if size == 0:
                    if abs(order.target - self.position(bar.symbol)) < item.lot_size:
                        self._status(order, 'rejected', 'LOT_SIZE')
                    continue
                if not self._open_lot(order, bar, direction * size, price):
                    continue
                budget = crypto.add_quantity(budget, -size) if item.kind == 'crypto' and not self.points else budget - size
                if order.immediate_entry:
                    # The premium percentages were configured before the order.
                    # Only these levels can protect the opening fill in this bar.
                    levels.update(self.protection.at_open(bar.time, {order.signal_id}))
            if self.position(bar.symbol) == order.target:
                self._status(order, 'filled')
        if item.perpetual and not self.points:
            crypto.liquidate(self, item, bar, at_open=False)
        self._risk_exits(bar, levels, budget, open_only=False)
        self.marks[bar.symbol] = bar.mark_ohlc[3] if item.perpetual and not self.points else bar.close

    def _risk_exits(self, bar: Bar, levels: dict, budget: int | float, *, open_only: bool) -> int | float:
        for entry in dict.fromkeys(lot.signal_id for lot in self.lots if lot.symbol == bar.symbol):
            record = levels.get(entry)
            if record is None or any(o.risk_entry_signal_id == entry for o in self.orders):
                continue
            quantity = 0
            for lot in self.lots:
                if lot.signal_id == entry:
                    quantity = crypto.add_quantity(quantity, lot.quantity)
            hit = trigger(record, 1 if quantity > 0 else -1, bar, open_only=open_only)
            if hit is None:
                continue
            reason, threshold, base, time, precision = hit
            terms = exit_terms(record, reason)
            signal_id = self.risk_signal(symbol=bar.symbol, entry_signal_id=entry,
                                         risk_level_id=record['id'], reason=reason, trigger_price=threshold,
                                         trigger_time=time, trigger_bar_time=bar.time,
                                         trigger_time_precision=precision, **terms)
            # Cancel an unfilled entry/reversal remainder before protective exit.
            for pending in list(self.orders):
                if pending.symbol == bar.symbol and pending.status == 'pending' and not pending.risk_entry_signal_id:
                    self._status(pending, 'cancelled', 'risk_exit_triggered')
            order = Order(f'risk:{record["id"]}', bar.symbol, crypto.add_quantity(self.position(bar.symbol), -quantity),
                          self.data.now, signal_id, exit_reason=reason, risk_entry_signal_id=entry,
                          risk_level_id=record['id'], trigger_price=threshold, trigger_time=time,
                          trigger_bar_time=bar.time, trigger_time_precision=precision,
                          risk_remaining_quantity=abs(quantity) if terms.get('pnl_override') is not None else 0,
                          **terms)
            self.orders.append(order)
            self.notify('order', order.report())
            budget = self._protective_fill(order, bar, budget, base, time, precision)
        return budget

    def _protective_fill(self, order: Order, bar: Bar, budget: int | float, base: float, time: float, precision: str) -> int | float:
        item = self.data.instrument(bar.symbol)
        if self.option_quote and item.kind == 'option' and any(
                lot.signal_id == order.risk_entry_signal_id and lot.chart_symbol for lot in self.lots):
            self.match_live_option(order.id, bar.trading_day)
            return budget
        for lot in list(self.lots):
            if lot.signal_id != order.risk_entry_signal_id:
                continue
            if not self.points and item.t_plus_one and lot.trading_day == bar.trading_day:
                if order.reason != 'T_PLUS_ONE':
                    self._status(order, 'pending', 'T_PLUS_ONE')
                continue
            if budget <= 0:
                if order.reason != 'VOLUME_LIMIT':
                    self._status(order, 'pending', 'VOLUME_LIMIT')
                break
            direction = -1 if lot.quantity > 0 else 1
            price = self._price(item, base, direction)
            # Slippage is an adverse execution cost and may extend past OHLC;
            # never silently discard a triggered exit merely for that reason.
            price = max(item.price_tick, price)
            size = min(abs(lot.quantity), budget)
            self._close_lot(order, lot, size, price, bar, time, precision)
            budget = crypto.add_quantity(budget, -size) if item.kind == 'crypto' and not self.points else budget - size
        if not any(lot.signal_id == order.risk_entry_signal_id for lot in self.lots):
            self._status(order, 'filled')
        return budget

    def _close_lot(self, order: Order, lot: Lot, size: int | float, price: float, bar: Bar | Quote, time: float, precision: str, *, insurance=0.0):
        item = self.data.instrument(bar.symbol)
        side = 1 if lot.quantity > 0 else -1
        signed = -side * size
        fee = self._execution_fee(item, signed, price, closing_today=lot.trading_day == bar.trading_day)
        entry_fee = lot.entry_fee * size / abs(lot.quantity)
        multiplier = 1 if self.points else item.multiplier
        gross = (price - lot.entry_price) * side * size * multiplier
        fees = entry_fee + fee
        net = gross - entry_fee - fee
        override = order.allocate_pnl(size)
        funding = lot.funding * size / abs(lot.quantity)
        if item.perpetual and not self.points:
            net += funding + insurance
            self.cash += insurance
        if item.cash_asset and not self.points:
            self.cash -= signed * price * item.multiplier + fee
        else:
            self.cash += (price - lot.basis) * side * size * multiplier - fee
        if override is not None:
            # Normal settlement already accounts for entry fees and any previous daily marks.
            self.cash += override - net
            gross, net = override + fees, override
        exit_details = {'exit_reason': order.exit_reason, 'exit_bar_time': bar.time,
                        'exit_time_precision': precision, 'risk_level_id': order.risk_level_id,
                        'trigger_price': order.trigger_price, 'trigger_time': order.trigger_time,
                        'trigger_bar_time': order.trigger_bar_time,
                        'trigger_time_precision': order.trigger_time_precision,
                        'exit_note': order.exit_note, 'pnl_override': override, 'net_pnl': net}
        self.trade_sequence += 1
        self.trades.append({'id': f'trade-{self.trade_sequence}', 'symbol': bar.symbol,
                            **({'chart_symbol': lot.chart_symbol, 'chart_entry_price': lot.chart_entry_price} if lot.chart_symbol else {}),
                            'side': 'long' if side > 0 else 'short', 'quantity': size,
                            'entry_time': lot.entry_time, 'exit_time': time,
                            'entry_price': lot.entry_price, 'exit_price': price,
                            'gross_pnl': gross, 'fees': fees,
                            'entry_signal_id': lot.signal_id, 'exit_signal_id': order.signal_id, **exit_details})
        if item.perpetual and not self.points:
            if insurance:
                self.trades[-1]['insurance_credit'] = insurance
            self.trades[-1].update(leverage=lot.leverage, funding=funding)
            exit_details.update(leverage=lot.leverage, funding=funding)
        lot.funding -= funding
        lot.entry_fee -= entry_fee
        lot.quantity = crypto.add_quantity(lot.quantity, signed)
        if lot.quantity == 0:
            self.lots.remove(lot)
        self._fill(order, signed, price, fee, bar, 'close', time=time, details=exit_details)

    def _fill(self, order: Order, quantity: int | float, price: float, fee: float, bar: Bar | Quote, offset: str,
              *, time: float | None = None, details: dict | None = None) -> None:
        self.fill_sequence += 1
        fill = {'id': f'fill-{self.fill_sequence}', 'order_id': order.id, 'signal_id': order.signal_id,
                'symbol': order.symbol, 'time': bar.time if time is None else time, 'trading_day': bar.trading_day,
                'quantity': quantity, 'price': price, 'fee': fee, 'offset': offset, **(details or {})}
        if order.leverage and 'leverage' not in fill:
            fill['leverage'] = order.leverage
        self.fills.append(fill)
        self.notify('fill', fill)
