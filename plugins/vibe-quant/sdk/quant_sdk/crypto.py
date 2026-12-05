"""Binance base-asset quantities and isolated USDT perpetual settlement."""
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR
from math import isfinite


def add_quantity(left, right):
    if isinstance(left, int) and isinstance(right, int):
        return left + right
    return float(Decimal(str(left)) + Decimal(str(right)))


def tick_price(base, direction, slippage, tick):
    unit = Decimal(str(tick))
    ticks = Decimal(str(base)) / unit + direction * Decimal(str(slippage))
    rounding = ROUND_CEILING if direction > 0 else ROUND_FLOOR
    return float(ticks.to_integral_value(rounding=rounding) * unit)


def step_budget(volume, participation, step):
    unit = Decimal(str(step))
    available = Decimal(str(volume)) * Decimal(str(participation))
    return float((available // unit) * unit)


def instrument_from_catalog(symbol, metadata, fees, settings):
    from .models import Instrument
    if not metadata.get('cryptoRules'):
        raise ValueError(f'{symbol} 缺少 Binance 数量步长或交易限额')
    return Instrument(symbol, 'crypto', metadata['priceTick'], fees=fees,
                      crypto_rules=metadata['cryptoRules'], default_leverage=settings.get('leverage', 1),
                      maintenance_rate=settings.get('maintenance_rate', 0.005))


def validate_order(item, target, current, leverage, lots):
    if type(target) not in (int, float) or not isfinite(target):
        raise ValueError('Crypto target must be a finite base-asset quantity')
    if Decimal(str(target)) % Decimal(str(item.crypto_rules['step'])):
        raise ValueError('Crypto quantity must match the exchange step')
    if not item.perpetual:
        if target < 0 or leverage is not None:
            raise ValueError('Spot requires a nonnegative target without leverage')
        return
    if leverage is not None:
        if type(leverage) is not int or not 1 <= leverage <= 125 or 1 / leverage <= item.maintenance_rate:
            raise ValueError('Invalid isolated leverage for configured maintenance margin')
        if current * target > 0 and any(lot.symbol == item.symbol and lot.leverage != leverage for lot in lots):
            raise ValueError('Cannot change leverage on an existing same-side position')


def order_limit(item, size, price, reduce_only):
    rules = item.crypto_rules
    if size > rules['max'] or size < rules['min']:
        return 'CRYPTO_QUANTITY_LIMIT'
    notional = Decimal(str(size)) * Decimal(str(price))
    if not (reduce_only and item.perpetual) and notional < Decimal(str(rules['minNotional'])):
        return 'CRYPTO_MIN_NOTIONAL'
    if 'maxNotional' in rules and notional > Decimal(str(rules['maxNotional'])):
        return 'CRYPTO_MAX_NOTIONAL'
    return ''


def begin_perpetual_minute(broker, item, bar):
    if not bar.mark_ohlc:
        raise ValueError(f'{bar.symbol} 缺少 {bar.time:g} 的标记价格，无法计算永续保证金')
    previous = broker.perpetual_minutes.get(bar.symbol)
    if previous is not None and bar.time <= previous:
        return False
    lots = [lot for lot in broker.lots if lot.symbol == bar.symbol]
    if lots and previous is not None and previous + 60 != bar.time:
        raise ValueError(f'{bar.symbol} 持仓期间缺少执行分钟 {previous + 60:g}，无法核对资金费与强平')
    broker.perpetual_minutes[bar.symbol] = bar.time
    broker.marks[bar.symbol] = bar.mark_ohlc[0]
    # Binance timestamps can include a few milliseconds. Settle positions carried
    # into the recorded minute before matching new orders at that minute's open.
    for _, rate, mark in bar.funding:
        for lot in lots:
            payment = -lot.quantity * mark * rate
            lot.funding += payment
            broker.cash += payment
            broker.funding_total += payment
    return True


def liquidate(broker, item, bar, at_open):
    from .execution import Order
    lots = [lot for lot in broker.lots if lot.symbol == bar.symbol]
    if not lots:
        return False
    quantity = broker.position(bar.symbol)
    entry_value = sum(lot.quantity * lot.entry_price for lot in lots)
    collateral = sum(abs(lot.quantity) * lot.entry_price / lot.leverage + lot.funding for lot in lots)
    threshold = (entry_value - collateral) / (quantity - abs(quantity) * item.maintenance_rate)
    opening, high, low, _ = bar.mark_ohlc
    observed = opening if at_open else low if quantity > 0 else high
    if (observed - threshold) * quantity > 0:
        return False
    price = opening if at_open else threshold
    for pending in broker.orders:
        if pending.symbol == bar.symbol and pending.status == 'pending':
            broker._status(pending, 'cancelled', 'ISOLATED_LIQUIDATION')
    when = bar.time if at_open else bar.end_time
    signal = broker.risk_signal(symbol=bar.symbol, reason='isolated_liquidation', trigger_price=threshold,
                                trigger_time=when, trigger_bar_time=bar.time)
    order = Order(f'liquidation:{signal}', bar.symbol, 0, when, signal, exit_reason='isolated_liquidation')
    broker.orders.append(order)
    broker.notify('order', order.report())
    # A gap through bankruptcy can consume at most this position's isolated collateral.
    exit_fees = sum(broker._execution_fee(item, -lot.quantity, price) for lot in lots)
    insurance = max(0, -(collateral + quantity * price - entry_value - exit_fees))
    for lot in lots:
        credit = insurance * abs(lot.quantity / quantity)
        broker._close_lot(order, lot, abs(lot.quantity), price, bar, when, 'open' if at_open else 'bar',
                          insurance=credit)
    broker._status(order, 'filled')
    return True
