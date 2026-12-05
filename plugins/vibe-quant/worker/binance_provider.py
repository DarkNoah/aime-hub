"""Public USDT spot market data. Each active pair has one incremental candle cursor."""
import json
import re
import sys
import threading
import time
from queue import Empty, Queue
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import urlopen

from common import bar, emit, instrument, quote
from order_book import snapshot

BASE = 'https://data-api.binance.vision/api/v3/'
PERIODS = {60: '1m', 3600: '1h', 86400: '1d'}
PAIR = re.compile(r'[A-Z0-9]+USDT')


def request(path, **params):
    try:
        with urlopen(BASE + path + '?' + urlencode(params), timeout=12) as response:
            return json.load(response)
    except HTTPError as error:
        if error.code in (418, 429):
            # Keep the collector alive and respect the exchange's shared-IP cooldown.
            remaining = max(1, int(error.headers.get('Retry-After', 60)))
            while remaining > 0:
                emit('status', state='error', message='Binance 限流，等待恢复', active=0)
                wait = min(remaining, 30)
                time.sleep(wait)
                remaining -= wait
        raise


def catalog(fetch):
    rows = []
    for item in fetch('exchangeInfo', permissions='SPOT')['symbols']:
        code = item['symbol']
        if (item['status'] != 'TRADING' or not item.get('isSpotTradingAllowed') or
                item['quoteAsset'] != 'USDT' or not PAIR.fullmatch(code)):
            continue
        tick = next(f['tickSize'] for f in item['filters'] if f['filterType'] == 'PRICE_FILTER')
        rows.append(instrument('BINANCE.' + code, item['baseAsset'] + '/USDT',
                               'crypto', item['baseAsset'], tick))
    if not rows:
        raise ValueError('Empty Binance catalog')
    for start in range(0, len(rows), 500):
        emit('catalog', instruments=rows[start:start + 500])
    emit('catalog_complete')


class Collector:
    def __init__(self, history, fetch=request):
        self.history = history
        self.fetch = fetch
        self.cursors = {}
        self.slow_refresh = {}

    def configure(self, plan):
        seeds = plan.get('barTimes', {})
        self.cursors = {symbol: self.cursors.get(symbol, dict(seeds.get(symbol, {})))
                        for symbol in dict.fromkeys(plan['symbols'] + plan.get('paper', []))
                        if symbol.startswith('BINANCE.') and PAIR.fullmatch(symbol[8:])}
        self.slow_refresh = {s: v for s, v in self.slow_refresh.items() if s in self.cursors}

    def candles(self, symbol, duration, now):
        offset = 8 * 3600
        current = (now + offset) // duration * duration - offset
        oldest = current - (self.history - 1) * duration
        cursors = self.cursors[symbol]
        # Re-read the last observed candle because it may have been unfinished.
        start = max(oldest, int(cursors.get(str(duration), 0)))
        while start <= current:
            count = min(1000, (current - start) // duration + 1)
            rows = self.fetch('klines', symbol=symbol[8:], interval=PERIODS[duration],
                              startTime=start * 1000, limit=count, timeZone='8')
            if not rows:
                break
            bars = []
            for row in rows:
                when = row[0] // 1000
                values = dict(zip(('open', 'high', 'low', 'close', 'volume'), row[1:6]))
                record = bar(symbol, duration, when, {**values, 'amount': row[7]})
                if record is None or when < start or when > current:
                    raise ValueError('Invalid Binance candle')
                bars.append(record)
            emit('data', bars=bars, quotes=[])
            cursors[str(duration)] = bars[-1]['time']
            start = bars[-1]['time'] + duration
            if len(rows) < count:
                break

    def quotes(self, symbols):
        codes = [s[8:] for s in symbols]
        data = self.fetch('ticker/24hr', symbols=json.dumps(codes, separators=(',', ':')))
        quotes, books = [], []
        for row in data:
            symbol = 'BINANCE.' + row['symbol']
            when = row['closeTime'] / 1000
            record = quote(symbol, when, row, dict(last='lastPrice', preClose='openPrice',
                           open='openPrice', high='highPrice', low='lowPrice', amount='quoteVolume',
                           bid='bidPrice', ask='askPrice'))
            if record is not None:
                quotes.append(record)
            books.append(snapshot(symbol, row, None, levels=1,
                                  price_key='{side}Price', volume_key='{side}Qty'))
        emit('data', quotes=quotes, bars=[], orderBooks=books)


def run(config):
    plans = Queue()

    def read_plans():
        for line in sys.stdin:
            plans.put(json.loads(line))

    threading.Thread(target=read_plans, daemon=True).start()
    if config.get('loadCatalog', True):
        catalog(request)
    collector = Collector(config['historyBars'])
    collector.configure(config)
    next_poll = {}
    while True:
        now = time.monotonic()
        next_poll = {symbol: next_poll.get(symbol, 0) for symbol in collector.cursors}
        symbols = [symbol for symbol, due in next_poll.items() if due <= now]
        active = len(next_poll)
        failed = 0
        for start in range(0, len(symbols), 20):
            batch = symbols[start:start + 20]
            try:
                collector.quotes(batch)
            except (URLError, ValueError, OSError):
                failed += 1
            for symbol in batch:
                now = int(time.time())
                try:
                    collector.candles(symbol, 60, now)
                    if collector.slow_refresh.get(symbol) != now // 60:
                        collector.candles(symbol, 3600, now)
                        collector.candles(symbol, 86400, now)
                        collector.slow_refresh[symbol] = now // 60
                except (URLError, ValueError, OSError):
                    failed += 1
                next_poll[symbol] = time.monotonic() + config['pollSeconds']
                emit('status', state='syncing', message='Binance 现货采集中', active=active)
        emit('status', state='error' if failed else ('syncing' if active else 'idle'),
             message='部分 Binance 行情获取失败，正在重试' if failed else
                     ('Binance 现货采集中' if active else '等待 Binance 现货订阅'), active=active)
        try:
            wait = max(0, min(next_poll.values()) - time.monotonic()) if next_poll else config['pollSeconds']
            plan = plans.get(timeout=min(wait, 30))
            collector.configure(plan)
            while not plans.empty():
                collector.configure(plans.get_nowait())
        except Empty:
            pass
