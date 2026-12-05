"""Binance native K-line streams and ordering shared with REST gap recovery."""
import json
import threading
import time

from common import bar

INTERVALS = {60: '1m', 3600: '1h', 86400: '1d'}
DURATIONS = {name: d for d, name in INTERVALS.items()}
PERP = '-PERP'
SPOT_WS = 'wss://data-stream.binance.vision/ws'
FUTURES_WS = 'wss://fstream.binance.com/market/ws'
SYMBOLS_PER_SOCKET = 200  # Three channels each, below the 1024-stream limit.


def channels(symbols):
    return {symbol[8:].removesuffix(PERP).lower() + '@kline_' + interval +
            ('@+08:00' if interval == '1d' and not symbol.endswith(PERP) else '')
            for symbol in symbols for interval in DURATIONS}


class MarketSocket(threading.Thread):
    def __init__(self, perpetual, proxy, symbols, receive):
        super().__init__(daemon=True)
        self.perpetual = perpetual
        self.proxy = proxy
        self.symbols = symbols
        self.receive = receive
        self.stop = threading.Event()

    def run(self):
        from websockets.sync.client import connect
        from websockets.exceptions import WebSocketException, InvalidStatus
        url = FUTURES_WS if self.perpetual else SPOT_WS
        delay = 1
        while not self.stop.is_set():
            try:
                # True follows system proxy settings. An explicit proxy owns this connection.
                with connect(url, proxy=self.proxy or True, compression=None, open_timeout=12,
                             close_timeout=1, ping_interval=25, ping_timeout=10) as socket:
                    subscribed = frozenset()
                    reconcile = 0
                    serial = 0
                    last_data = time.monotonic()
                    while not self.stop.is_set():
                        now = time.monotonic()
                        if self.symbols != subscribed and now >= reconcile:
                            wanted = self.symbols
                            old, new = channels(subscribed), channels(wanted)
                            for method, names in [('UNSUBSCRIBE', old - new), ('SUBSCRIBE', new - old)]:
                                if names:
                                    serial += 1
                                    socket.send(json.dumps(dict(method=method, params=sorted(names), id=serial)))
                            subscribed = wanted
                            reconcile = now + 1
                        try:
                            msg = json.loads(socket.recv(timeout=1))
                        except TimeoutError:
                            if time.monotonic() - last_data > 45:
                                break
                            continue
                        if not isinstance(msg, dict):
                            raise ValueError('Invalid Binance stream message')
                        if 'code' in msg or 'error' in msg:
                            raise ValueError('Binance rejected a stream subscription')
                        if msg.get('e') == 'kline':
                            self.receive(msg, self.perpetual)
                            last_data = time.monotonic()
                            delay = 1
            except (WebSocketException, OSError, ValueError, KeyError, TypeError, EOFError) as error:
                if isinstance(error, InvalidStatus) and error.response.status_code in (418, 429):
                    retry = error.response.headers.get('Retry-After', '')
                    delay = max(delay, int(retry) if retry.isdigit() else 60)
            self.stop.wait(delay)
            delay = min(delay * 2, 30)


class LiveKlines:
    def __init__(self, proxy, emit):
        self.proxy = proxy
        self.emit = emit
        self.lock = threading.Lock()
        self.symbols = frozenset()
        self.sockets = {}
        self.last = {}
        self.previous = {}
        self.seen = {}

    def configure(self, symbols):
        symbols = frozenset(symbols)
        with self.lock:
            if self.symbols == symbols:
                return
            self.symbols = symbols
            self.last = {k: v for k, v in self.last.items() if k[0] in symbols}
            self.previous = {k: v for k, v in self.previous.items() if k[0] in symbols}
            self.seen = {k: v for k, v in self.seen.items() if k[0] in symbols}
            keep = set()
            for perpetual in (False, True):
                group = sorted(s for s in symbols if s.endswith(PERP) == perpetual)
                for i in range(0, len(group), SYMBOLS_PER_SOCKET):
                    key = (perpetual, i)
                    keep.add(key)
                    wanted = frozenset(group[i:i + SYMBOLS_PER_SOCKET])
                    if key in self.sockets:
                        self.sockets[key].symbols = wanted
                    else:
                        socket = MarketSocket(perpetual, self.proxy, wanted, self.receive)
                        self.sockets[key] = socket
                        socket.start()
            for key in self.sockets.keys() - keep:
                self.sockets.pop(key).stop.set()

    def fresh(self, symbol, duration, current):
        with self.lock:
            key = (symbol, duration)
            return (key in self.seen and self.last[key][0] >= current and
                    time.monotonic() - self.seen[key] < 10)

    def lagging(self):
        with self.lock:
            cutoff = time.monotonic() - 10
            return sum(self.seen.get((s, 60), float('-inf')) < cutoff for s in self.symbols)

    def receive(self, msg, perpetual):
        k = msg['k']
        symbol = 'BINANCE.' + k['s'] + (PERP if perpetual else '')
        duration = DURATIONS.get(k['i'])
        if duration is None or k['s'] != msg['s']:
            return
        start, event = int(k['t']) // 1000, int(msg['E'])
        offset = 0 if perpetual else 8 * 3600
        if ((start + offset) % duration or k['T'] != (start + duration) * 1000 - 1 or
                type(k['x']) is not bool or event < k['t']):
            return
        row = bar(symbol, duration, start, dict(open=k['o'], high=k['h'], low=k['l'],
                                                close=k['c'], volume=k['v'], amount=k['q']))
        if row is None:
            return
        key = (symbol, duration)
        with self.lock:
            if symbol not in self.symbols:
                return
            if self.accept(key, start, int(k['n']), k['x'], event):
                self.seen[key] = time.monotonic()
                self.emit('data', quotes=[], bars=[row], sourceEventAtMs=event)

    def accept(self, key, start, trades, closed, event):
        # Called under lock, including the subsequent emit: a slow REST reply cannot
        # roll the chart or the async ClickHouse writer back to an earlier revision.
        latest = self.last.get(key)
        older = latest is not None and start < latest[0]
        if older and not (closed and event == 0):
            return False
        previous = self.previous.get(key) if older else latest
        if previous and start == previous[0]:
            _, count, final, stamp = previous
            if (trades < count or final and not closed or
                    trades == count and closed == final and event <= stamp):
                return False
        version = (start, trades, closed, event)
        if older:
            if previous is None or start >= previous[0]:
                self.previous[key] = version
        else:
            if latest and start > latest[0]:
                self.previous[key] = latest
            self.last[key] = version
        return True

    def rest(self, symbol, duration, rows, trades, current):
        with self.lock:
            if symbol not in self.symbols:
                return
            records = [row for row, n in zip(rows, trades)
                       if self.accept((symbol, duration), row['time'], n, row['time'] < current, 0)]
            if records:
                self.emit('data', bars=records, quotes=[])
