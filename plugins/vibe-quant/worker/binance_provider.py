"""Public Binance spot and USDⓈ-M perpetual market data. Each active pair has one incremental candle cursor."""
import json
import math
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
from binance_stream import INTERVALS, PERP, LiveKlines
from binance_indicators import OptionChains, PAIRS, TradeMinutes, historical_windows

BASE = 'https://data-api.binance.vision/api/v3/'
FUTURES_BASE = 'https://fapi.binance.com/fapi/v1/'
OPTIONS_BASE = 'https://eapi.binance.com/eapi/v1/'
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


class RateLimits:
    def __init__(self):
        self.until = {}
        self.lock = threading.Lock()

    def check(self, base):
        with self.lock:
            if time.monotonic() < self.until.get(base, 0):
                raise URLError('Binance 限流，等待恢复')

    def defer(self, base, seconds):
        with self.lock:
            self.until[base] = max(self.until.get(base, 0), time.monotonic() + seconds)


def request(path, *, proxy_url=None, base=BASE, rate_limits=None, **params):
    if rate_limits:
        rate_limits.check(base)
    url = base + path + '?' + urlencode(params)
    try:
        if proxy_url:
            return proxy_request(url, proxy_url)
        with urlopen(url, timeout=REQUEST_TIMEOUT) as response:
            return json.load(response)
    except HTTPError as error:
        if base in (BASE, FUTURES_BASE) and error.code in (418, 429):
            # Keep the collector alive and respect the exchange's shared-IP cooldown.
            remaining = max(1, int(error.headers.get('Retry-After', 60)))
            if rate_limits:
                rate_limits.defer(base, remaining)
            while remaining > 0:
                emit('status', state='error', message='Binance 限流，等待恢复', active=0)
                wait = min(remaining, 30)
                time.sleep(wait)
                remaining -= wait
        raise


def market_instruments(items, perpetual):
    for item in items:
        code = item['symbol']
        if (item['status'] != 'TRADING' or item['quoteAsset'] != 'USDT' or not PAIR.fullmatch(code)
                or (perpetual and (item['contractType'] != 'PERPETUAL' or item['marginAsset'] != 'USDT'))
                or (not perpetual and not item.get('isSpotTradingAllowed'))):
            continue
        filters = {f['filterType']: f for f in item['filters']}
        lots = [filters[k] for k in ('LOT_SIZE', 'MARKET_LOT_SIZE') if k in filters]
        step = max((float(f['stepSize']) for f in lots), default=0)
        limits = [float(f['maxQty']) for f in lots if float(f['maxQty']) > 0]
        if not math.isfinite(step) or step <= 0 or not limits:
            continue
        bounds = filters.get('NOTIONAL', {})
        minimum = filters.get('MIN_NOTIONAL', {})
        rule = dict(step=step, min=max(float(f['minQty']) for f in lots), max=min(limits),
                    minNotional=max(float(minimum.get('notional', minimum.get('minNotional', 0)))
                                    if minimum.get('applyToMarket', True) else 0,
                                    float(bounds.get('minNotional', 0)) if bounds.get('applyMinToMarket') else 0))
        if bounds.get('applyMaxToMarket'):
            rule['maxNotional'] = float(bounds['maxNotional'])
        suffix = PERP if perpetual else ''
        name = item['baseAsset'] + ('/USDT 永续' if perpetual else '/USDT')
        yield dict(instrument('BINANCE.' + code + suffix, name, 'crypto', item['baseAsset'],
                              filters['PRICE_FILTER']['tickSize']), cryptoRules=rule, volumeMultiple=1)


def catalog(fetch, pending):
    for perpetual in sorted(pending):
        try:
            params = {'base': FUTURES_BASE} if perpetual else {'permissions': 'SPOT'}
            rows = list(market_instruments(fetch('exchangeInfo', **params)['symbols'], perpetual))
            if not rows:
                raise ValueError('Empty Binance catalog')
            for start in range(0, len(rows), 500):
                emit('catalog', instruments=rows[start:start + 500])
            pending.remove(perpetual)
        except (URLError, ValueError, OSError, KeyError, TypeError) as error:
            market = 'USDT 永续' if perpetual else 'USDT 现货'
            reason = f'（HTTP {error.code}）' if isinstance(error, HTTPError) else ''
            emit('status', state='error', message=f'Binance {market}目录获取失败{reason}，稍后重试', active=0)
    if not pending:
        emit('catalog_complete')
    return not pending


def active_symbols(plan):
    return [symbol for symbol in dict.fromkeys(plan['symbols'] + plan.get('paper', []))
            if symbol.startswith('BINANCE.') and PAIR.fullmatch(symbol[8:].removesuffix(PERP))]


class Indicators:
    def __init__(self, history):
        self.trade_history = history
        self.trades = {}
        self.option_minute = {}
        self.backfills = {}

    def configure(self, plan):
        active = PAIRS.intersection(active_symbols(plan))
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


class Collector:
    def __init__(self, history, fetch=request, live=None):
        self.live = live
        self.history = history
        self.fetch = fetch
        self.cursors = {}
        self.slow_refresh = {}

    def configure(self, plan):
        seeds = plan.get('barTimes', {})
        self.cursors = {symbol: self.cursors.get(symbol, dict(seeds.get(symbol, {})))
                        for symbol in active_symbols(plan)}
        self.slow_refresh = {s: v for s, v in self.slow_refresh.items() if s in self.cursors}

    def candles(self, symbol, duration, now):
        perpetual = symbol.endswith(PERP)
        offset = 0 if perpetual else 8 * 3600
        current = (now + offset) // duration * duration - offset
        oldest = current - (self.history - 1) * duration
        cursors = self.cursors[symbol]
        # Re-read the last observed candle because it may have been unfinished.
        start = max(oldest, int(cursors.get(str(duration), 0)))
        end = current - duration if self.live and self.live.fresh(symbol, duration, current) else current
        while start <= end:
            count = min(1000, (end - start) // duration + 1)
            params = {'base': FUTURES_BASE} if perpetual else {'timeZone': '8'}
            rows = self.fetch('klines', symbol=symbol[8:].removesuffix(PERP), interval=INTERVALS[duration],
                              startTime=start * 1000, limit=count, **params)
            if not rows:
                break
            bars = []
            for row in rows:
                when = row[0] // 1000
                values = dict(zip(('open', 'high', 'low', 'close', 'volume'), row[1:6]))
                record = bar(symbol, duration, when, {**values, 'amount': row[7]})
                if record is None or when < start or when > end:
                    raise ValueError('Invalid Binance candle')
                bars.append(record)
            if self.live:
                self.live.rest(symbol, duration, bars, [int(r[8]) for r in rows], current)
            else:
                emit('data', bars=bars, quotes=[])
            last = bars[-1]['time']
            cursors[str(duration)] = last + duration if last < current else last
            start = bars[-1]['time'] + duration
            if len(rows) < count:
                break

    def quotes(self, symbols):
        spot = [s[8:] for s in symbols if not s.endswith(PERP)]
        failures = 0
        if spot:
            try:
                rows = self.fetch('ticker/24hr', symbols=json.dumps(spot, separators=(',', ':')))
                self.emit_quotes(rows, False)
            except (URLError, ValueError, OSError, KeyError, TypeError):
                failures += 1
        for symbol in symbols:
            if not symbol.endswith(PERP):
                continue
            code = symbol[8:].removesuffix(PERP)
            try:
                ticker = self.fetch('ticker/24hr', base=FUTURES_BASE, symbol=code)
                book = self.fetch('ticker/bookTicker', base=FUTURES_BASE, symbol=code)
                self.emit_quotes([{**ticker, **book}], True)
            except (URLError, ValueError, OSError, KeyError, TypeError):
                failures += 1
        return failures

    @staticmethod
    def emit_quotes(rows, perpetual):
        quotes, books = [], []
        for row in rows:
            symbol = 'BINANCE.' + row['symbol'] + (PERP if perpetual else '')
            when = min(row['closeTime'], row.get('time', row['closeTime'])) / 1000
            record = quote(symbol, when, row, dict(last='lastPrice', preClose='openPrice',
                           open='openPrice', high='highPrice', low='lowPrice', amount='quoteVolume',
                           bid='bidPrice', ask='askPrice'))
            if record is not None:
                quotes.append(record)
            books.append(snapshot(symbol, row, None, levels=1,
                                  price_key='{side}Price', volume_key='{side}Qty'))
        emit('data', quotes=quotes, bars=[], orderBooks=books)


def wait_messages(inbox, due):
    timeout = max(0, min(30, due - time.monotonic()))
    try:
        yield inbox.get(timeout=timeout)
        while True:
            yield inbox.get_nowait()
    except Empty:
        return


def collect_indicators(config, fetch, plans, market):
    catalog_due = 0 if config.get('loadCatalog', True) else float('inf')
    pending_catalog = {False, True}
    collector = Indicators(config.get('tradeHistoryBars') or config['historyBars'])
    collector.configure(config)
    options = OptionChains(partial(fetch, base=OPTIONS_BASE))
    trade_due = {}
    backfill_due = {}
    option_errors = {}
    last_error = None
    while True:
        now = time.monotonic()
        if now >= catalog_due:
            catalog_due = float('inf') if catalog(fetch, pending_catalog) else time.monotonic() + 60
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
        if analytics_error != last_error:
            market.put(analytics_error)
            last_error = analytics_error
        due = min([catalog_due, *trade_due.values(), *backfill_due.values(),
                   time.monotonic() + config['pollSeconds']])
        for plan in wait_messages(plans, due):
            collector.configure(plan)
            trade_due = {s: t for s, t in trade_due.items() if s in collector.trades}
            backfill_due = {s: t for s, t in backfill_due.items() if s in collector.backfills}
            option_errors = {s: message for s, message in option_errors.items() if s in collector.trades}


def collect_market(config, fetch, inbox, live):
    collector = Collector(config['historyBars'], fetch, live)
    collector.configure(config)
    next_poll = {}
    analytics_error = ''
    while True:
        now = time.monotonic()
        next_poll = {s: next_poll.get(s, 0) for s in collector.cursors}
        symbols = [s for s, due in next_poll.items() if due <= now]
        active = len(next_poll)
        failed = 0
        for start in range(0, len(symbols), 20):
            batch = symbols[start:start + 20]
            deadline = time.monotonic() + config['pollSeconds']
            for symbol in batch:
                try:
                    collector.candles(symbol, 60, int(time.time()))
                except (URLError, ValueError, OSError):
                    failed += 1
            failed += collector.quotes(batch)
            for symbol in batch:
                now = int(time.time())
                try:
                    if collector.slow_refresh.get(symbol) != now // 60:
                        collector.candles(symbol, 3600, now)
                        collector.candles(symbol, 86400, now)
                        collector.slow_refresh[symbol] = now // 60
                except (URLError, ValueError, OSError):
                    failed += 1
                next_poll[symbol] = deadline
                emit('status', state='syncing', message='Binance 行情采集中', active=active)
        lagging = live.lagging()
        status = (f'{lagging} 个 Binance 标的等待 K 线推送，REST 采集中' if lagging else
                  'Binance WebSocket 行情采集中' if active else '等待 Binance 行情订阅')
        emit('status', state='error' if failed or analytics_error else ('syncing' if active else 'idle'),
             message=analytics_error or ('部分 Binance 行情获取失败，正在重试' if failed else
                     status), active=active)
        due = min(next_poll.values(), default=time.monotonic() + config['pollSeconds'])
        for message in wait_messages(inbox, due):
            if message is None:
                raise RuntimeError('Binance indicator worker exited')
            if isinstance(message, str):
                analytics_error = message
            else:
                collector.configure(message)
                next_poll = {s: t for s, t in next_poll.items() if s in collector.cursors}


def run(config):
    market, indicators = Queue(), Queue()
    fetch = partial(request, proxy_url=config.get('binanceProxyUrl'), rate_limits=RateLimits())

    live = LiveKlines(config.get('binanceProxyUrl'), emit)

    def read_plans():
        for line in sys.stdin:
            plan = json.loads(line)
            live.configure(active_symbols(plan))
            market.put(plan)
            indicators.put(plan)

    def analytics():
        try:
            collect_indicators(config, fetch, indicators, market)
        finally:
            market.put(None)

    live.configure(active_symbols(config))
    threading.Thread(target=read_plans, daemon=True).start()
    threading.Thread(target=analytics, daemon=True).start()
    try:
        collect_market(config, fetch, market, live)
    finally:
        live.configure([])
