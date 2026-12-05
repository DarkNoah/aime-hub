"""Per-subscription Binance order flow and options snapshots."""
from datetime import datetime, timezone
from math import ceil, isfinite
import time
from urllib.error import HTTPError

from common import emit, number

PAIRS = {'BINANCE.BTCUSDT', 'BINANCE.ETHUSDT'}
PAGE = 1000


class TradeMinutes:
    """Advance by aggregate ID, including prints with identical timestamps."""
    def __init__(self, symbol, start, seed=None, end=None):
        self.symbol = symbol
        self.minute = start
        self.last_id = None
        self.levels = {}
        self.end = end
        self.end_id = None
        if seed and seed['time'] >= start:
            self.minute = seed['time']
            self.last_id = int(seed['lastId']) if seed['lastId'] >= 0 else None
            if seed['through'] >= self.minute + 60:
                self.minute += 60
            else:
                self.levels = {p: [b, s] for p, b, s in zip(seed['prices'], seed['buys'], seed['sells'])}

    def row(self, through):
        return dict(symbol=self.symbol, time=self.minute, through=through, lastId=self.last_id if self.last_id is not None else -1,
                    prices=list(self.levels), buys=[v[0] for v in self.levels.values()],
                    sells=[v[1] for v in self.levels.values()])

    def poll(self, fetch):
        cursor = {'startTime': self.minute * 1000} if self.last_id is None else {'fromId': self.last_id + 1}
        limit = PAGE
        if self.end is not None:
            if self.last_id is None:
                cursor['endTime'] = self.end * 1000 - 1
            else:
                # Binance rejects combining fromId with endTime. Bound ID pages
                # by the first print of the following window.
                if self.end_id is None:
                    boundary = fetch('aggTrades', symbol=self.symbol[8:], startTime=self.end*1000, limit=1)
                    if not boundary:
                        raise ValueError('Missing aggregate trade boundary')
                    self.end_id = int(boundary[0]['a'])
                limit = min(PAGE, self.end_id - self.last_id - 1)
        page = fetch('aggTrades', symbol=self.symbol[8:], limit=limit, **cursor) if limit > 0 else []
        # Validate the whole page before advancing any cursor.
        fresh = []
        prior = self.last_id
        last_time = self.minute * 1000
        for trade in page:
            ident, when = int(trade['a']), int(trade['T'])
            if self.last_id is not None and ident <= self.last_id:
                continue
            price, size = float(trade['p']), float(trade['q'])
            if (prior is not None and ident != prior + 1 or when < last_time or
                    self.end is not None and when >= self.end * 1000 or
                    not (isfinite(price) and price > 0 and isfinite(size) and size > 0) or
                    not isinstance(trade['m'], bool)):
                raise ValueError('Invalid Binance aggregate trade sequence')
            fresh.append((ident, when, price, size, trade['m']))
            prior, last_time = ident, when
        rows = []
        for ident, when, price, size, buyer_is_maker in fresh:
            minute = when // 60000 * 60
            while self.minute < minute:
                rows.append(self.row(self.minute + 60))
                self.minute += 60
                self.levels = {}
            self.last_id = ident
            # The quantity is in BTC/ETH. Buyer as maker means the seller crossed the spread.
            self.levels.setdefault(price, [0.0, 0.0])[int(buyer_is_maker)] += size
        if self.end is not None and (len(page) < limit or self.end_id is not None and self.last_id == self.end_id - 1):
            while self.minute < self.end:
                rows.append(self.row(self.minute + 60))
                self.minute += 60
                self.levels = {}
        elif fresh:
            rows.append(self.row(last_time / 1000))
        if rows:
            emit('data', bars=[], quotes=[], tradeMinutes=rows)
        return len(page) == PAGE and self.minute != self.end


def historical_windows(symbol, oldest, end, saved):
    """Newest missing blocks first. Each cursor only owns its half-open window."""
    complete = set(saved.get('complete', []))
    partial = {r['time']: r for r in saved.get('partial', [])}
    windows = []
    while end > oldest:
        if end - 60 in complete:
            end -= 60
            continue
        start = end - 60
        while start > oldest and end-start < 1800 and start-60 not in complete and start not in partial:
            start -= 60
        windows.append(TradeMinutes(symbol,start,partial.get(start),end))
        end = start
    return windows


class OptionChains:
    def __init__(self, fetch):
        self.transport = fetch
        self.retry_at = 0
        self.catalog = []
        self.catalog_until = 0
        self.marks = {}
        self.mark_minute = None
        self.failed_minute = None

    def fetch(self, path, **params):
        if time.monotonic() < self.retry_at:
            raise ValueError('Binance options in cooldown')
        try:
            return self.transport(path, **params)
        except HTTPError as error:
            if error.code in (418, 429):
                retry = error.headers.get('Retry-After', '') if error.headers else ''
                self.retry_at = time.monotonic() + (max(1,int(retry)) if retry.isdigit() else 60)
            elif error.code == 451:
                self.retry_at = time.monotonic() + 900
            raise

    def snapshot(self, symbol, now):
        minute = int(now) // 60
        if self.failed_minute == minute:
            raise ValueError('Binance option market unavailable')
        try:
            if now >= self.catalog_until:
                self.catalog = self.fetch('exchangeInfo')['optionSymbols']
                self.catalog_until = now + 900
            if self.mark_minute != minute:
                self.marks = {r['symbol']: r for r in self.fetch('mark')}
                self.mark_minute = minute
        except (OSError, ValueError, KeyError, TypeError):
            self.failed_minute = minute
            raise
        underlying = symbol[8:]
        chain = [o for o in self.catalog if o['underlying'] == underlying
                 and o.get('status', 'TRADING') == 'TRADING' and int(o['expiryDate']) > now * 1000]
        expiries = sorted({int(o['expiryDate']) for o in chain})[:2]
        if not expiries:
            raise ValueError('No Binance option expiries')
        oi = {}
        for expiry in expiries:
            date = datetime.fromtimestamp(expiry / 1000, timezone.utc).strftime('%y%m%d')
            rows = self.fetch('openInterest', underlyingAsset=underlying[:-4], expiration=date)
            oi.update({r['symbol']: r for r in rows})
        index = self.fetch('index', underlying=underlying)
        observed = time.time()
        spot = number(index.get('indexPrice'))
        if not spot or spot <= 0 or abs(observed - int(index['time']) / 1000) > 120 or observed - now >= 60:
            raise ValueError('Stale Binance option snapshot')
        legs = []
        for option in chain:
            expiry = int(option['expiryDate'])
            if expiry not in expiries or option.get('side') not in ('CALL', 'PUT'):
                continue
            name = option['symbol']
            mark = self.marks.get(name, {})
            position = oi.get(name, {})
            timestamp = number(position.get('timestamp'))
            size = number(position.get('sumOpenInterest')) if timestamp and abs(observed - timestamp / 1000) <= 300 else None
            legs.append(dict(symbol=name, strike=float(option['strikePrice']), right=option['side'][0],
                             expiry=datetime.fromtimestamp(expiry / 1000, timezone.utc).isoformat(),
                             multiplier=float(option['unit']), price=number(mark.get('markPrice')), oi=size,
                             gamma=number(mark.get('gamma')), iv=number(mark.get('markIV')), delta=number(mark.get('delta'))))
        return dict(symbol=symbol, time=ceil(observed), spot=spot, chain=legs)
