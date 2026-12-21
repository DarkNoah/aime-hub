"""One SDK handle for each requested symbol and data series in the live session."""
import math
import time
from collections import deque

from common import DURATIONS
from tq_near import PREFIX


class TqSubscriptions:
    def __init__(self, api, history_bars, durations=DURATIONS):
        self.api = api
        self.history_bars = history_bars
        self.durations = durations
        self.quotes = {}
        self.serials = {}
        self.full = set()
        self.products = {}
        self.references = set()
        self.near = {}
        self.near_full = set()
        self.near_references = set()
        self.symbols = set()
        self.pending = deque()
        self.registering = None

    def configure(self, plan, months=None):
        months = months or {}
        old_symbols, old_full, old_products = self.symbols, self.full, self.products
        old_near, old_near_full, old_near_references = self.near, self.near_full, self.near_references

        def actuals(symbols):
            return {months[s].actual if s in months else s for s in symbols
                    if not s.startswith(PREFIX) or s in months}

        self.near = {month.actual: month for month in months.values()}
        self.near_full = set(plan['symbols']) & months.keys()
        self.near_references = set(plan.get('references', [])) & months.keys()
        self.full = actuals(plan['symbols'])
        self.products = plan.get('products', {})
        self.references = actuals(plan.get('references', []))
        paper = actuals(plan.get('paper', []))
        self.symbols = self.full | paper | self.references | self.products.keys()
        # Prioritise interactive subscriptions over initialising a whole option chain.
        order = dict.fromkeys([*sorted(self.full | paper | self.references), *self.products])
        self.pending = deque(s for s in order if s not in self.quotes or
                             any((s, duration) not in self.serials for duration in self.periods(s)))
        # A new alias needs the cached history even when its dated contract
        # was already active in a chart, an archive, or another user's watchlist.
        resumed = (self.symbols - old_symbols) | (self.full - old_full) | (self.products.keys() - old_products.keys())
        added_aliases = (self.near_full - old_near_full) | (self.near_references - old_near_references)
        resumed.update(s for s, month in self.near.items() if old_near.get(s) != month or month.symbol in added_aliases)
        return resumed

    def periods(self, symbol):
        if symbol in self.full:
            return self.durations
        return (60,) if symbol in self.products or symbol in self.references else ()

    def minute(self, symbol):
        key = (symbol, 60)
        if key not in self.serials:
            previous = self.products.get(symbol, 0)
            length = self.history_bars
            if previous and symbol not in self.full:
                length = min(length, max(2, math.ceil((time.time() - previous) / 60) + 2))
            self.serials[key] = self.api.get_kline_serial(symbol, 60, data_length=length)

    def register(self, batch):
        groups = {}
        for symbol in batch:
            if symbol not in self.quotes:
                # Stock/ETF and index grants can differ from futures permissions.
                grant = symbol if symbol.startswith(('SSE.', 'SZSE.')) else 'futures'
                groups.setdefault(grant, []).append(symbol)
        for symbols in groups.values():
            self.quotes.update(zip(symbols, self.api.get_quote_list(symbols)))
        for symbol in batch:
            for duration in self.periods(symbol):
                if duration == 60:
                    self.minute(symbol)
                elif (symbol, duration) not in self.serials:
                    self.serials[symbol, duration] = self.api.get_kline_serial(
                        symbol, duration, data_length=self.history_bars)

    def register_actuals(self, symbols, ticks, targets):
        missing_minutes = [s for s in symbols if (s, 60) not in self.serials]
        missing_ticks = [s for s in targets if ticks is not None and s not in ticks.frames]
        if not missing_minutes and not missing_ticks:
            return

        async def register():
            for symbol in missing_minutes:
                self.minute(symbol)
            for symbol in missing_ticks:
                ticks.subscribe(symbol)

        self.api.create_task(register())

    def register_next(self):
        if not self.pending or (self.registering and not self.registering.done()):
            return
        # Inside a Tq task these calls register handles without blocking the
        # quote loop on each individual chart's initial history.
        count = min(12, max(1, 64000 // self.history_bars), len(self.pending))
        batch = [self.pending.popleft() for _ in range(count)]

        async def register():
            self.register(batch)

        self.registering = self.api.create_task(register())
