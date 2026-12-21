"""Select a single long option from contemporaneous, completed minute bars."""
from dataclasses import asdict, dataclass, replace
from datetime import date, timedelta
from itertools import groupby
from math import ceil, floor
import re

from .execution import Order
from .models import Bar, Instrument
from .protection import trigger
from .risk import RiskLevels, accept, publish

INDEX_OPTIONS = {'IM': 'MO', 'IF': 'IO', 'IH': 'HO'}
CASH_INDEX = {'MO': 'SSE.000852', 'IO': 'SSE.000300', 'HO': 'SSE.000016'}
INDEX_OPTION_CODE = re.compile(r'CFFEX\.(?:MO|IO|HO)(\d{2})(\d{2})-([CP])-(\d+(?:\.\d+)?)')


def index_reference(item):
    if item.option_underlying in CASH_INDEX.values():
        return Instrument(item.option_underlying, 'stock', .01, tradable=False)
    return None


def index_chain(actual):
    match = re.fullmatch(r'CFFEX\.(IM|IF|IH)(\d{4})', actual)
    return f'CFFEX.{INDEX_OPTIONS[match[1]]}{match[2]}-' if match else None


@dataclass(frozen=True)
class OptionTerms:
    symbol: str
    option_right: str
    strike: float
    option_underlying: str
    expiry_day: str | None
    tradable: bool = True


def option_terms(meta, source, calendar):
    symbol = meta['symbol']
    match = INDEX_OPTION_CODE.fullmatch(symbol)
    right = meta.get('optionRight') or (match[3] if match else None)
    strike = meta.get('strike') or (float(match[4]) if match else None)
    if right not in ('C', 'P') or not strike or strike <= 0:
        return None
    expiry = meta.get('expiryDay')
    if match and not expiry:
        # Legacy index-option catalogs only stored the qualified code. On an
        # unknown holiday, the third Friday bounds the verified holding period.
        first = date(2000 + int(match[1]), int(match[2]), 1)
        day = first + timedelta(days=(4 - first.weekday()) % 7 + 14)
        while calendar.days.get(day) is False:
            day += timedelta(days=1)
        expiry = day.isoformat()
    underlying = CASH_INDEX[symbol[6:8]] if match else meta.get('underlying') or source
    return OptionTerms(symbol, right, strike, underlying, expiry)


def catalog_option(meta, source, fees, calendar):
    terms = option_terms(meta, source, calendar)
    if not terms:
        return None
    multiple = meta.get('volumeMultiple') or (100 if INDEX_OPTION_CODE.fullmatch(terms.symbol) else None)
    if not multiple:
        return None
    return Instrument(kind='option', price_tick=meta['priceTick'], multiplier=multiple, fees=fees, **asdict(terms))


def choose_option(instruments, right, reference, minute, participation_rate, mode, *, indicative=False, quantity=1,
                  rejections=None):
    """Rank one side of a chain using only bars from the reference's completed minute."""
    def reject(reason):
        if rejections is not None:
            rejections[reason] += 1

    candidates = []
    spots = {reference.symbol: reference}
    for item in instruments:
        symbol = item.symbol
        if not item.tradable or item.option_right != right or (item.expiry_day and item.expiry_day < reference.trading_day):
            continue
        bar = minute(symbol)
        if not bar:
            reject('OPTION_MINUTE_MISSING')
            continue
        if bar.volume <= 0:
            reject('NO_TRADES')
            continue
        if bar.close <= 0:
            reject('INVALID_PREMIUM')
            continue
        if bar.day_volume is None:
            reject('DAY_VOLUME_MISSING')
            continue
        low_volume = floor(bar.volume * participation_rate) < quantity
        if low_volume and not indicative:
            reject('INSUFFICIENT_VOLUME')
            continue
        underlying = item.option_underlying
        if underlying not in spots:
            spots[underlying] = minute(underlying)
        spot = spots[underlying]
        if not spot or spot.close <= 0:
            reject('UNDERLYING_MINUTE_MISSING')
            continue
        intrinsic = max(0., (spot.close - item.strike) * (1 if right == 'C' else -1))
        below_intrinsic = intrinsic > bar.close
        if below_intrinsic and not indicative:
            reject('BELOW_INTRINSIC')
            continue
        share = (bar.close - intrinsic) / bar.close
        expiry_week = bool(item.expiry_day and
                           date.fromisoformat(item.expiry_day).isocalendar()[:2] ==
                           date.fromisoformat(bar.trading_day).isocalendar()[:2])
        # Round only floating-point noise when comparing economically identical shares.
        rank = (below_intrinsic, low_volume and not below_intrinsic,
                round(abs(share - 1 / 3), 12), abs(bar.day_volume - 1000))
        decision = dict(symbol=symbol, mode=mode, reference_symbol=underlying,
                        reference_price=spot.close, intrinsic_value=intrinsic, time_value_ratio=share,
                        premium=bar.close, volume=bar.volume, day_volume=bar.day_volume,
                        expiry_day=item.expiry_day, expiry_week=expiry_week)
        if indicative and (below_intrinsic or low_volume):
            decision['basis'] = 'below_intrinsic' if below_intrinsic else 'low_volume'
        candidates.append((rank, decision))
    if not candidates:
        return None, '无同分钟有效标的价、权利金、当日累计量且可成交一手的期权'
    best_rank = min(rank for rank, _ in candidates)
    tied = [quote for rank, quote in candidates if rank == best_rank]
    in_week = [quote for quote in tied if quote['expiry_week']]
    if in_week:
        return min(in_week, key=lambda q: (abs(q['premium'] - 200), q['symbol'])), ''
    return min(tied, key=lambda q: q['symbol']), ''


def choose_live_option(instruments, right, underlying, end, day, minute_at, participation_rate, mode, *,
                       quantity=1, rejections=None, previous=None):
    """Prefer a current executable pick. Only a missing leg permits the preceding minute's pick."""
    chain = [item for item in instruments if item.option_right == right and item.option_underlying == underlying
             and item.tradable and (not item.expiry_day or item.expiry_day >= day)]

    def minute(symbol, stamp):
        bar = minute_at(symbol, stamp)
        if bar and bar.is_final and bar.duration == 60 and bar.end_time == stamp and bar.trading_day == day:
            return bar
        return None

    def pick(stamp, counts=None):
        spot = minute(underlying, stamp)
        if not spot or spot.close <= 0:
            if counts is not None and chain:
                counts['UNDERLYING_MINUTE_MISSING'] += len(chain)
            return None, '缺少同分钟标的价格'
        return choose_option(chain, right, spot, lambda s: minute(s, stamp), participation_rate, mode,
                             quantity=quantity, rejections=counts)

    choice, reason = pick(end, rejections)
    if choice:
        return dict(choice, selection_end=end), ''
    if not previous or previous['selection_end'] != end - 60:
        previous, _ = pick(end - 60)
    if previous:
        # Never sidestep a known volume, price or intrinsic-value rejection by using an older bar.
        current = minute(previous['symbol'], end)
        spot = minute(underlying, end)
        if not current or ((not spot or spot.close <= 0) and current.close > 0 and current.day_volume is not None
                           and floor(current.volume * participation_rate) >= quantity):
            return dict(previous, selection_end=end - 60), ''
    return None, reason


class OptionRouter:
    def __init__(self, context, settings):
        self.allow_unsettled_expiry = False
        self.ctx = context
        self.settings = replace(settings,
            stop_loss_pct=context.params.get('option_stop_loss_pct', settings.stop_loss_pct),
            take_profit_pct=context.params.get('option_take_profit_pct', settings.take_profit_pct))
        self.signal = context.params.get('symbol')
        if not self.signal:
            raise ValueError('option_execution requires params["symbol"]')
        # The binding survives a main-contract roll until the original option closes.
        self.state = {}
        self.minute_opens = {}
        self.live_picks = {}
        self.known = set()
        self.by_underlying = {}
        self.by_month = {}
        for item in context.data._instruments.values():
            self.register(item)

    def register(self, item):
        if item.kind != 'option':
            return
        self.by_underlying.setdefault(item.option_underlying, set()).add(item.symbol)
        prefix = re.match(r'^CFFEX\.(?:IO|MO|HO)\d{4}-', item.symbol)
        if prefix:
            self.by_month.setdefault(prefix[0], set()).add(item.symbol)

    @property
    def broker(self):
        return self.ctx._runner.broker

    def actual(self):
        return self.ctx.data.resolve_contract(self.signal)

    def holding(self):
        return bool(self.state and self.broker.position(self.state['contract']))

    def handles(self, symbol):
        if symbol == self.state.get('source'):
            return True
        if symbol != self.signal and symbol != self.ctx.data._contracts.get(self.signal):
            return False
        if self.ctx.data.instrument(self.signal).kind == 'continuous' and self.signal not in self.ctx.data._contracts:
            return False
        actual = self.actual()
        return bool(index_chain(actual) or self.signal in self.known or actual in self.known or actual in self.by_underlying)

    def position(self, symbol):
        if not self.state or symbol not in (self.signal, self.state['source'], self.ctx.data._contracts.get(self.signal)):
            return 0
        return self.state['direction'] * self.broker.position(self.state['contract'])

    def _minute(self, symbol, end=None):
        rows = self.ctx.data.history(symbol, 60, 1, as_of=end)
        if rows and self.ctx.now - rows[0].end_time < 60 and (end is None or rows[0].end_time == end):
            return rows[0]
        return None

    def observe_opens(self, bars, received_at):
        # The option is matched before the signal bar callback. Both legs of
        # this batch have arrived. Expose only the source open at the fill instant.
        self.minute_opens = {b.symbol: (received_at, b.time, b.open) for b in bars
                             if isinstance(b, Bar) and b.is_final and b.duration == 60
                             and self.ctx.data.instrument(b.symbol).kind != 'option'}

    def snapshot_events(self, events):
        for received_at, group in groupby(events, key=lambda event: event.available_at):
            batch = list(group)
            self.observe_opens((event.payload for event in batch), received_at)
            yield from batch

    def _reference_at(self, symbol, time, *, at_open=False):
        """Latest signal-side observation already delivered at the simulated fill time."""
        opening = self.minute_opens.get(symbol)
        if at_open and opening and opening[:2] == (self.ctx.now, time):
            return time, opening[2]
        prices = []
        for duration in dict.fromkeys((60, self.ctx.params.get('duration', 60))):
            bars = self.ctx.data.history(symbol, duration, 1, as_of=min(time, self.ctx.now))
            if bars:
                prices.append((bars[0].end_time, bars[0].close))
        quote = self.ctx.data.quote(symbol)
        if quote and quote.time <= time and quote.last is not None:
            prices.append((quote.time, quote.last))
        return max(prices, key=lambda p: p[0], default=None)

    def _routed_signal(self, signal_id):
        # A premium protection order belongs to its opening signal. Follow the
        # order's own provenance even if a callback has already changed the binding.
        for signal in reversed(self.ctx._runner.signals):
            if signal['id'] != signal_id:
                continue
            if signal['kind'] == 'risk_exit':
                signal_id = signal['entry_signal_id']
                continue
            if signal['kind'] == 'target_position' and signal.get('signal_symbol') == self.signal:
                return signal
            break
        return None

    def strategy_report(self, kind, report):
        """Project only routed orders into strategy coordinates. Broker records stay native."""
        contract = report['symbol']
        item = self.ctx.data.instrument(contract)
        if item.kind != 'option' or not (signal := self._routed_signal(report['signal_id'])):
            return report
        source = signal['source_contract']
        symbol = signal.get('order_symbol', self.signal)
        mapped = dict(report, symbol=symbol, signal_symbol=self.signal,
                      source_contract=source, execution_symbol=contract)
        direction = 1 if item.option_right == 'C' else -1
        if kind == 'order':
            return dict(mapped, target=direction * report['target'], execution_target=report['target'])
        price_symbol = symbol
        at_open = report.get('exit_time_precision', 'open') == 'open'
        reference = self._reference_at(symbol, report['time'], at_open=at_open)
        if reference is None and source != symbol:
            price_symbol = source
            reference = self._reference_at(source, report['time'], at_open=at_open)
        return dict(mapped, quantity=direction * report['quantity'], execution_quantity=report['quantity'],
                    execution_price=report['price'], price_symbol=price_symbol,
                    price_time=reference[0] if reference else None, price=reference[1] if reference else None)

    def select(self, source, direction):
        choice, _ = self._select(source, direction)
        return choice

    def _select(self, source, direction):
        reference = self._minute(source)
        if not reference:
            return None, '缺少信号标的当分钟参考价'
        chain = index_chain(source)
        symbols = self.by_month.get(chain, ()) if chain else self.by_underlying.get(source, ())

        if self.broker.option_quote:
            key = (source, reference.trading_day, reference.end_time, direction)
            if key in self.live_picks:
                return self.live_picks[key]

            def minute_at(symbol, end):
                if symbol in self.ctx.data._instruments:
                    rows = self.ctx.data.history(symbol, 60, 1, as_of=end)
                    return rows[0] if rows else None
                return None

            underlying = CASH_INDEX[chain[6:8]] if chain else source
            previous = self.live_picks.get((source, reference.trading_day, reference.end_time - 60, direction))
            return choose_live_option((self.ctx.data.instrument(s) for s in symbols), 'C' if direction > 0 else 'P',
                                      underlying, reference.end_time, reference.trading_day, minute_at,
                                      self.broker.config.participation_rate, self.settings.mode,
                                      previous=previous[0] if previous else None)

        def minute(symbol):
            if symbol in self.ctx.data._instruments:
                return self._minute(symbol, reference.end_time)
            return None

        return choose_option((self.ctx.data.instrument(s) for s in symbols), 'C' if direction > 0 else 'P',
                             reference, minute, self.broker.config.participation_rate, self.settings.mode)

    def _chart_decision(self):
        reference = self._reference_at(self.signal, self.ctx.now)
        bars = self.ctx.data.history(self.signal, self.ctx.params.get('duration', 60), 1)
        candle_time = bars[-1].time if bars and reference and bars[-1].end_time == reference[0] else self.ctx.now
        return dict(chart_symbol=self.signal, chart_price=reference[1] if reference else None, chart_time=candle_time)

    def _open(self, source, direction, reason, order_symbol=None):
        choice, skip_reason = self._select(source, direction)
        if not choice:
            signal_id = self.ctx.emit('option_entry_skipped', signal_symbol=self.signal, source_contract=source,
                                      direction=direction, reason=skip_reason, mode=self.settings.mode)
            # No broker order exists. Resolve the strategy's pending intent as
            # a rejection, without recording a virtual trade in the option account.
            order = Order(signal_id, order_symbol or self.signal, direction, self.ctx.now, signal_id,
                          status='rejected', reason=skip_reason, exit_reason=reason or 'strategy_signal')
            report = dict(asdict(order), signal_symbol=self.signal, source_contract=source,
                          execution_symbol=None, execution_target=None)
            accept(self.ctx, self.ctx._runner.strategy.on_order(self.ctx, report))
            return signal_id
        contract = choice['symbol']
        origin = {'order_symbol': order_symbol} if order_symbol and order_symbol != self.signal else {}
        binding = self.state = dict(contract=contract, source=source, direction=direction, **origin)
        signal = self.ctx._emit('target_position', dict(choice, target=1, signal_symbol=self.signal,
                                source_contract=source, direction=direction, reason=reason, **origin),
                                chart=self._chart_decision())
        binding['entry'] = signal
        order = self.broker.target_position(contract, 1, now=self.ctx.now, signal_id=signal,
                                            reason=reason, immediate_entry=True)
        binding['entry_order'] = order
        if self.broker.option_quote:
            self.broker.match_live_option(order, self.ctx.trading_day)
            if self.state is binding and not self.broker.position(contract):
                self.state = {}
        else:
            binding['entry_deadline'] = ceil(self.ctx.now / 60) * 60 + 60
        return order

    def target(self, symbol, quantity, reason, *, trigger_details=None):
        if type(quantity) is not int:
            raise ValueError('Target position must be an integer')
        direction = (quantity > 0) - (quantity < 0)
        source = self.actual() if symbol == self.signal else symbol
        binding = self.state
        if binding:
            contract = binding['contract']
            held = self.broker.position(contract)
            pending = next((o for o in reversed(self.broker.orders)
                            if o.symbol == contract and o.status == 'pending'), None)
            if held or pending:
                if direction == binding['direction'] and (not pending or pending.target == 1):
                    return binding.get('entry_order', binding['entry'])
                if held and direction == binding['direction'] and pending and not pending.risk_entry_signal_id:
                    self.broker.cancel(pending.id)
                    binding.pop('next', None)
                    return binding['entry_order']
                if pending and pending.target == 1:
                    self.broker.cancel(pending.id)
                if held:
                    binding['next'] = (source, direction, reason, symbol) if direction else None
                    if pending and pending.target == 0:
                        return pending.id
                    exit_target = dict(symbol=contract, target=0, signal_symbol=self.signal,
                                       source_contract=binding['source'], reason=reason)
                    if 'order_symbol' in binding:
                        exit_target['order_symbol'] = binding['order_symbol']
                    chart = trigger_details or self._chart_decision()
                    exit_id = self.ctx._emit('target_position', exit_target, chart=chart)
                    order = self.broker.target_position(contract, 0, now=self.ctx.now, signal_id=exit_id, reason=reason,
                                                        risk_level_id=chart.get('source_risk_level_id'), exit_note=chart.get('exit_note', ''))
                    if self.broker.option_quote:
                        self.broker.match_live_option(order, self.ctx.trading_day)
                        reversal = binding.pop('next', None)
                        if self.state is binding and not self.broker.position(contract):
                            self.state = {}
                            if reversal:
                                return self._open(*reversal)
                    return order
            self.state = {}
        if direction:
            return self._open(source, direction, reason, symbol)
        return self.ctx.emit('option_flat', source_contract=source)

    def on_bar(self, bar):
        if self.broker.option_quote and bar.duration == 60:
            source = self.ctx.data._contracts.get(self.signal, self.signal)
            if bar.symbol == source:
                # Both sides are ready before the strategy callback. A cold start
                # or a late update can still rebuild the pair from retained bars.
                self.live_picks = {(source, bar.trading_day, bar.end_time, side): self._select(source, side)
                                   for side in (1, -1)}
            elif bar.symbol != self.signal and any(end == bar.end_time for _, _, end, _ in self.live_picks):
                self.live_picks.clear()
        if not self.state:
            return
        if bar.duration != 60 and bar.symbol != self.signal:
            return
        binding = self.state
        contract = binding['contract']
        held = self.broker.position(contract)
        if not held and bar.symbol == binding['source']:
            entry_id = binding.get('entry_order')
            if entry_id and bar.end_time >= binding.get('entry_deadline', float('inf')):
                entry = next((o for o in reversed(self.broker.orders) if o.id == entry_id), None)
                if entry and entry.status == 'pending':
                    self.broker.cancel(entry.id)
                    self.ctx.log('未收到可成交的期权分钟线，入场已取消', symbol=contract)
                binding.pop('entry_deadline', None)
        if held:
            expiry = self.ctx.data.instrument(contract).expiry_day
            if expiry and bar.trading_day > expiry:
                if self.allow_unsettled_expiry:
                    # Preserve the paid lot at its last observed mark until settlement
                    # data exists. New signals may bind to a current contract.
                    for order in self.broker.orders:
                        if order.symbol == contract and order.status == 'pending':
                            self.broker.cancel(order.id)
                    self.state = {}
                    return
                raise ValueError(f'{contract} 持仓跨越到期日，缺少交割结算数据')
        if held and (levels := binding.get('source_levels')) and bar.symbol == levels['symbol']:
            if levels['time'] > bar.time:
                levels = next((r for r in reversed(self.ctx._runner.risk_levels)
                               if r.get('execution_symbol') == contract and r['entry_signal_id'] == binding['entry']
                               and r['symbol'] == bar.symbol and r['time'] <= bar.time), None)
            if levels and (hit := trigger(levels, binding['direction'], bar)):
                offset = self.ctx.data.chart_offset(self.signal, bar.symbol)
                self.target(binding['source'], 0, hit[0], trigger_details=dict(
                    chart_symbol=self.signal, chart_time=bar.time, chart_price=hit[1] + offset if offset is not None else None,
                    source_risk_level_id=levels.get('id'), exit_note=levels.get(hit[0] + '_note', '')))
                if not self.broker.option_quote or not self.broker.position(contract):
                    binding.pop('source_levels', None)
        reversal = binding.get('next')
        if reversal and not held and bar.symbol == reversal[0]:
            self.state = {}
            self._open(*reversal)

    def after_fill(self, fill):
        if fill['offset'] != 'open' or self.state.get('entry') != fill['signal_id']:
            return
        reference = self._reference_at(self.signal, fill['time'], at_open=True)
        lot = self.broker.lots[-1]
        lot.chart_symbol = self.signal
        lot.chart_entry_price = reference[1] if reference else None
        stop, profit = self.settings.stop_loss_pct, self.settings.take_profit_pct
        if stop is not None or profit is not None:
            price = fill['price']
            publish(self.ctx, RiskLevels(fill['symbol'], entry_id=fill['signal_id'],
                    stop_loss=price * (1 - stop / 100) if stop else None,
                    take_profit=price * (1 + profit / 100) if profit else None), active_from=fill['time'])
