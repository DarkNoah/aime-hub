"""Join confirmed source, index and option minutes before a monitor decision."""

from datetime import datetime
from time import monotonic, time
from zoneinfo import ZoneInfo

from quant_sdk import Bar
from quant_sdk.data import CONTINUOUS_PREFIXES
from quant_sdk.hub import DataError, event_for, option_bars
from quant_sdk.models import InstrumentUpdate, Quote, Roll
from quant_sdk.options import catalog_option, index_reference, index_chain

JOIN_WAIT_SECONDS = 10


def instruments(client, source, start, end, fees, calendar):
    for meta in client.option_chain(source, start, end):
        item = catalog_option(meta, source, fees, calendar)
        if item:
            yield item
            ref = index_reference(item)
            if ref and ref.symbol != source:
                yield ref


class MarketOptionCoverage:
    """Hold auxiliary bars until the signal, mapped future and an option share a closed minute."""
    def __init__(self, runner):
        self.router = runner.option_router
        self.data = runner.data
        self.minute_end = self.covered_end = None
        self.signal_seen = self.live_pending = False
        self.pending = []
        self.minutes = {}
        if self.router:
            self.router.allow_unsettled_expiry = True

    def _actual(self):
        signal = self.router.signal
        return self.data._contracts.get(signal) if self.data.instrument(signal).kind == 'continuous' else signal

    def has_prices(self, day, *, live=False):
        router = self.router
        actual = self._actual()
        if actual not in self.minutes:
            return False
        chain = index_chain(actual)
        candidates = router.by_month.get(chain, ()) if chain else router.by_underlying.get(actual, ())
        bound = router.state.get('contract')
        if bound and router.broker.position(bound):
            expiry = self.data.instrument(bound).expiry_day
            if not expiry or expiry >= day:
                if live and router.broker.option_quote:
                    # A source exit needs only the bound contract's live quote.
                    return True
                candidates = (bound,)
        for symbol in candidates:
            bar = self.minutes.get(symbol)
            if bar and bar.day_volume is not None and self.data.instrument(symbol).option_underlying in self.minutes:
                return True
        if live:
            end = self.minute_end - 60

            def previous(symbol):
                rows = self.data.history(symbol, 60, 1, as_of=min(end, self.data.now))
                if rows and rows[0].end_time == end and rows[0].trading_day == day and rows[0].close > 0:
                    return rows[0]
                return None

            for symbol in candidates:
                bar = previous(symbol)
                if bar and bar.day_volume is not None and previous(self.data.instrument(symbol).option_underlying):
                    return True
        return False

    def _gap(self):
        # Let the host resume from the preceding checkpoint. Recovery writes
        # history only; a genuinely missing price still cannot trigger an order.
        stamp = datetime.fromtimestamp(self.minute_end - 60, ZoneInfo('Asia/Shanghai'))
        raise DataError(f'{self.router.signal} {stamp:%Y-%m-%d %H:%M}（北京时间）分钟行情未齐，等待补算')

    def accept(self, event, *, live=False):
        if not self.router:
            return (event,)
        bar = event.payload
        if isinstance(bar, (InstrumentUpdate, Roll)):
            if isinstance(bar, Roll) and bar.symbol == self.router.signal:
                self.pending.clear()
                self.minutes.clear()
                self.covered_end = None
                self.signal_seen = self.live_pending = False
            return (event,)
        if isinstance(bar, Quote):
            return (event,) if not self.pending and self.covered_end is not None and 0 <= event.available_at - self.covered_end < 60 else ()
        if (live and bar.is_final and bar.duration == 60 and bar.symbol not in (self.router.signal, self._actual())
                and 60 <= event.available_at - bar.end_time < 120):
            # A late auxiliary row can complete the previous snapshot. Never re-run the previous source.
            return (event,)
        if not bar.is_final or (self.minute_end is not None and bar.end_time < self.minute_end):
            return ()
        if self.live_pending and self.pending and (
                bar.end_time != self.minute_end or event.available_at >= self.minute_end + 60):
            self._gap()
        if bar.end_time != self.minute_end:
            self.minute_end = bar.end_time
            self.pending.clear()
            self.minutes.clear()
            self.signal_seen = self.live_pending = False
        expiry = self.data.instrument(bar.symbol).expiry_day
        if expiry and bar.trading_day > expiry:
            return ()
        if self.covered_end == self.minute_end:
            return (event,)
        if bar.duration == 60 and bar.close > 0:
            self.minutes[bar.symbol] = bar
        self.pending.append(event)
        if bar.symbol == self.router.signal:
            self.signal_seen = True
            self.live_pending = live
        if not self.signal_seen or not self.has_prices(bar.trading_day, live=live):
            if (self.live_pending and event.available_at >= self.minute_end + JOIN_WAIT_SECONDS
                    and self.router.signal in self.minutes and self._actual() in self.minutes):
                self._gap()
            return ()
        self.covered_end = self.minute_end
        batch, self.pending = self.pending, []
        # If the signal arrived first, the router still needs the auxiliary
        # closes and the one-minute source before a higher-period decision.
        batch.sort(key=lambda item: (item.payload.symbol == self.router.signal, item.payload.duration))
        received = max(item.available_at for item in batch)
        self.router.observe_opens(self.minutes.values(), received)
        # A delayed leg makes the batch actionable only at its arrival; never
        # backdate an auxiliary callback or a fill to an already skipped instant.
        return [item if item.available_at == received else event_for(item.payload, received)
                for item in batch]


class LiveOptionEvents:
    """Serialize each live minute with its chain before spooling subsequent events."""

    def __init__(self, stream, client, signal, fees, calendar, retained=None):
        self.stream, self.client, self.signal = stream, client, signal
        self.stop_event = stream.stop_event
        self.fees, self.calendar = fees, calendar
        self.retained = retained
        self.holding = False
        self.actual = None if signal.startswith(CONTINUOUS_PREFIXES) else signal
        self.catalog_key = None
        self.refresh_at = 0
        self.items = {}
        self.last_minute = {}
        self.paired = None
        self.seen_bars = {}

    def _snapshot(self, bar):
        # The collector may publish the source, index and the two halves of
        # the chain separately. Retry only missing rows, not the whole archive.
        remaining = min(JOIN_WAIT_SECONDS, bar.end_time + JOIN_WAIT_SECONDS - time())
        deadline = monotonic() + remaining
        chain = index_chain(self.actual)
        expected = {s for s, item in self.items.items()
                    if item.kind == 'option' and (not item.expiry_day or item.expiry_day >= bar.trading_day)
                    and (s.startswith(chain) if chain else item.option_underlying == self.actual)}
        options = expected.copy()
        expected.update({self.items[s].option_underlying for s in options} & self.items.keys())
        rows = {}

        def paired(stamp):
            symbols = {s for (t, s), row in rows.items() if t == stamp and row.close > 0}
            return any(self.items[s].option_underlying == self.actual or
                       self.items[s].option_underlying in symbols for s in options & symbols)

        requested = self.items
        delay = .25
        while not self.stop_event.is_set():
            for row in option_bars(self.client, requested, bar.time - 60, bar.end_time, self.calendar):
                if row.trading_day != bar.trading_day:
                    continue
                rows[row.time, row.symbol] = row
                if row.end_time == bar.end_time:
                    expected.discard(row.symbol)
            # Read both minutes together, including on startup. Do not wait for a
            # late or partial chain when an adjacent snapshot is already available.
            if self.holding or self.paired == (self.actual, bar.trading_day, bar.time) or paired(bar.time - 60):
                break
            left = deadline - monotonic()
            if not expected or left <= 0:
                break
            if self.stop_event.wait(min(left, delay)):
                break
            delay = min(2, delay * 2)
            requested = {s: self.items[s] for s in expected}
        if paired(bar.time):
            self.paired = (self.actual, bar.trading_day, bar.end_time)
        return [rows[k] for k in sorted(rows)]

    def __iter__(self):
        received = 0
        for event in self.stream:
            received = max(received, event.available_at)
            bar = event.payload
            if isinstance(bar, Roll) and bar.symbol == self.signal:
                self.actual = bar.contract
            if (isinstance(bar, Bar) and bar.is_final and bar.duration == 60 and bar.symbol == self.actual
                    and bar.time > self.last_minute.get(self.actual, 0)):
                started = time()
                self.last_minute[self.actual] = bar.time
                key = self.actual, bar.trading_day
                if key != self.catalog_key or bar.time >= self.refresh_at:
                    self.catalog_key = key
                    self.refresh_at = bar.time + 60
                    # Continue valuing the previous month's option until expiry, even across a roll.
                    self.items = {s: i for s, i in self.items.items()
                                  if not i.expiry_day or i.expiry_day >= bar.trading_day}
                    if self.retained:
                        self.items[self.retained.symbol] = self.retained
                        self.retained = None
                    for item in instruments(self.client, self.actual, bar.time, bar.end_time, self.fees, self.calendar):
                        self.refresh_at = bar.time + 900
                        if item.symbol not in self.items:
                            self.items[item.symbol] = item
                            yield event_for(InstrumentUpdate(item.symbol, bar.time, bar.trading_day, item), received)
                snapshot = self._snapshot(bar)
                if self.stop_event.is_set():
                    return
                # Keep queued quotes monotonic. Never re-stamp stale input as a
                # fresh trading opportunity when the worker is catching up.
                if 0 <= started - bar.end_time < JOIN_WAIT_SECONDS:
                    received = max(received, time())
                for option in snapshot:
                    if option.time > self.seen_bars.get(option.symbol, -1):
                        self.seen_bars[option.symbol] = option.time
                        yield event_for(option, received)
            yield event if received == event.available_at else event_for(bar, received)
