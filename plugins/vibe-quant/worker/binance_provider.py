"""Public USDT spot market data. Each active pair has one incremental candle cursor."""
import json
import os
import re
import subprocess
import sys
import threading
import time
from functools import partial
from queue import Empty, Queue
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import urlopen

from common import bar, emit, instrument, quote
from order_book import snapshot
from binance_indicators import OptionChains, PAIRS, TradeMinutes, historical_windows

BASE = 'https://data-api.binance.vision/api/v3/'
OPTIONS_BASE = 'https://eapi.binance.com/eapi/v1/'
PERIODS = {60: '1m', 3600: '1h', 86400: '1d'}
PAIR = re.compile(r'[A-Z0-9]+USDT')
REQUEST_TIMEOUT = 12


def proxy_request(url, proxy_url):
    # Keep proxy credentials out of argv. An explicit proxy takes precedence over NO_PROXY.
    result = subprocess.run(
        ['curl', '--disable', '--silent', '--globoff', '--noproxy', '',
         '--max-time', str(REQUEST_TIMEOUT), '--write-out', r'\n%{http_code}\n%header{retry-after}', url],
        env={**os.environ, 'https_proxy': proxy_url}, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode:
        raise URLError('Binance 行情代理连接失败')
    body, status, retry_after = result.stdout.rsplit(b'\n', 2)
    code = int(status)
    if not 200 <= code < 300:
        headers = {'Retry-After': retry_after.decode('ascii')} if retry_after.isdigit() else {}
        raise HTTPError(url, code, 'Binance 行情请求失败', headers, None)
    return json.loads(body)


def request(path, *, proxy_url=None, base=BASE, **params):
    url = base + path + '?' + urlencode(params)
    try:
        if proxy_url:
            return proxy_request(url, proxy_url)
        with urlopen(url, timeout=REQUEST_TIMEOUT) as response:
            return json.load(response)
    except HTTPError as error:
        if base == BASE and error.code in (418, 429):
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
    def __init__(self, history, fetch=request, trade_history=None):
        self.history = history
        self.fetch = fetch
        self.cursors = {}
        self.slow_refresh = {}
        self.trades = {}
        self.option_minute = {}
        self.trade_history = trade_history or history
        self.backfills = {}

    def configure(self, plan):
        seeds = plan.get('barTimes', {})
        self.cursors = {symbol: self.cursors.get(symbol, dict(seeds.get(symbol, {})))
                        for symbol in dict.fromkeys(plan['symbols'] + plan.get('paper', []))
                        if symbol.startswith('BINANCE.') and PAIR.fullmatch(symbol[8:])}
        self.slow_refresh = {s: v for s, v in self.slow_refresh.items() if s in self.cursors}
        active = PAIRS.intersection(self.cursors)
        self.trades = {s: v for s, v in self.trades.items() if s in active}
        self.backfills = {s: v for s, v in self.backfills.items() if s in active}
        self.option_minute = {s: m for s, m in self.option_minute.items() if s in active}
        minute = int(time.time()) // 60 * 60
        for symbol in active - self.trades.keys():
            seed = plan.get('tradeMinutes', {}).get(symbol)
            oldest = minute - (self.trade_history - 1) * 60
            recent = max(oldest, minute - 5*60)
            start = max(recent, seed['time']) if seed else recent
            self.trades[symbol] = TradeMinutes(symbol, start, seed)
            self.backfills[symbol] = historical_windows(symbol, oldest, start, plan.get('tradeHistory', {}).get(symbol, {}))
            self.option_minute[symbol] = plan.get('optionTimes', {}).get(symbol, 0) // 60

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
    fetch = partial(request, proxy_url=config.get('binanceProxyUrl'))
    if config.get('loadCatalog', True):
        catalog(fetch)
    collector = Collector(config['historyBars'], fetch, config.get('tradeHistoryBars'))
    collector.configure(config)
    options = OptionChains(partial(fetch, base=OPTIONS_BASE))
    trade_due = {}
    backfill_due = {}
    option_errors = {}
    next_poll = {}
    while True:
        now = time.monotonic()
        next_poll = {symbol: next_poll.get(symbol, 0) for symbol in collector.cursors}
        symbols = [symbol for symbol, due in next_poll.items() if due <= now]
        active = len(next_poll)
        failed = 0
        trade_due = {s: trade_due.get(s, 0) for s in collector.trades}
        backfill_due = {s: backfill_due.get(s, 0) for s, windows in collector.backfills.items() if windows}
        analytics_error = ''
        option_errors = {s: message for s, message in option_errors.items() if s in collector.trades}
        for symbol, cursor in collector.trades.items():
            if trade_due[symbol] <= now:
                try:
                    more = cursor.poll(fetch)
                    trade_due[symbol] = time.monotonic() + (0 if more else min(10, config['pollSeconds']))
                except (URLError, ValueError, OSError, KeyError, TypeError):
                    trade_due[symbol] = time.monotonic() + 10
                    analytics_error = 'Binance 聚合成交获取失败，正在重试'
            if symbol in backfill_due and backfill_due[symbol] <= now:
                windows = collector.backfills[symbol]
                try:
                    window = windows[0]
                    window.poll(fetch)
                    if window.minute == window.end:
                        windows.pop(0)
                    backfill_due[symbol] = time.monotonic() + 2
                except (URLError, ValueError, OSError, KeyError, TypeError):
                    backfill_due[symbol] = time.monotonic() + 30
                    analytics_error = 'Binance 历史聚合成交回补失败，正在重试'
        for symbol in collector.trades:
            wall = time.time()
            minute = int(wall) // 60
            if collector.option_minute.get(symbol) == minute:
                continue
            collector.option_minute[symbol] = minute
            try:
                chain = options.snapshot(symbol, wall)
                emit('data', bars=[], quotes=[], optionChains=[chain])
                collector.option_minute[symbol] = chain['time'] // 60
                option_errors.pop(symbol, None)
            except (URLError, ValueError, OSError, KeyError, TypeError) as error:
                reason = f'HTTP {error.code}' if isinstance(error, HTTPError) else '暂不可用'
                option_errors[symbol] = f'{symbol[8:]} 期权行情{reason}，稍后重试'
        analytics_error = analytics_error or '；'.join(option_errors.values())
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
        emit('status', state='error' if failed or analytics_error else ('syncing' if active else 'idle'),
             message=analytics_error or ('部分 Binance 行情获取失败，正在重试' if failed else
                     ('Binance 现货采集中' if active else '等待 Binance 现货订阅')), active=active)
        try:
            due = [*next_poll.values(), *trade_due.values(), *backfill_due.values()]
            wait = max(0, min(due) - time.monotonic()) if due else config['pollSeconds']
            plan = plans.get(timeout=min(wait, 30))
            collector.configure(plan)
            trade_due = {s: t for s, t in trade_due.items() if s in collector.trades}
            while not plans.empty():
                collector.configure(plans.get_nowait())
        except Empty:
            pass
