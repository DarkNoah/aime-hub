import io
import sys
import threading
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
from binance_stream import LiveKlines, channels
from binance_provider import BASE, FUTURES_BASE, Collector, RateLimits, catalog, request, run


class BinanceTest(unittest.TestCase):
    def test_slow_spot_trade_history_does_not_block_live_candles(self):
        waiting = threading.Event()
        second_bar = threading.Event()
        minute_closes = []
        def transport(url, proxy):
            path = urlsplit(url)
            if path.path.endswith('/aggTrades'):
                waiting.set()
                second_bar.wait(3)
                return []
            if path.path.endswith('/ticker/24hr'):
                return []
            params = parse_qs(path.query)
            self.assertTrue(waiting.wait(1))
            close = len(minute_closes) + 1
            return [[int(params['startTime'][0]), 1, close, 1, close, 1, 0, 1, close]]

        def emit(kind, **data):
            for row in data.get('bars', []):
                if row['duration'] == 60:
                    minute_closes.append(row['close'])
                    if len(minute_closes) == 2:
                        second_bar.set()

        def history(config, fetch, plans, market):
            fetch('aggTrades', symbol='BTCUSDT')

        with patch('sys.stdin', io.StringIO()), patch('binance_provider.emit', emit), \
                patch('binance_stream.MarketSocket.start'), patch('binance_provider.proxy_request', transport), \
                patch('binance_provider.collect_indicators', history):
            with self.assertRaisesRegex(RuntimeError, 'indicator worker exited'):
                run(dict(symbols=['BINANCE.BTCUSDT'], historyBars=1, pollSeconds=.02,
                         binanceProxyUrl='http://proxy.example'))
        self.assertEqual(minute_closes[:2], [1, 2])

    def test_live_streams_reconfigure_and_do_not_roll_back_on_rest_or_reconnect(self):
        from unittest.mock import Mock
        emit = Mock()
        btc, perp = 'BINANCE.BTCUSDT', 'BINANCE.BTCUSDT-PERP'
        feed = LiveKlines(None, emit)
        def tick(start, n, price, event, final=False):
            return dict(e='kline', s='BTCUSDT', E=event, k=dict(s='BTCUSDT', t=start*1000,
                        T=(start+60)*1000-1, i='1m', o='1', h=price, l='1', c=price,
                        v=str(n), q=str(n), n=n, x=final))
        with patch('binance_stream.MarketSocket.start'):
            feed.configure([btc, perp])
            self.assertEqual(len(feed.sockets), 2)
            self.assertIn('btcusdt@kline_1d@+08:00', channels([btc]))
            self.assertIn('btcusdt@kline_1d', channels([perp]))
            feed.receive(tick(120, 10, '2', 125000), False)
            current = emit.call_args.kwargs['bars'][0]
            self.assertEqual(emit.call_args.kwargs['sourceEventAtMs'], 125000)
            self.assertTrue(feed.fresh(btc, 60, 120))
            feed.rest(btc, 60, [dict(current, close=1)], [9], 120)
            feed.receive(tick(120, 9, '1', 124000), False)
            self.assertEqual(emit.call_count, 1)
            feed.receive(tick(120, 12, '3', 180000, True), False)
            feed.receive(tick(180, 1, '4', 182000), False)
            feed.rest(btc, 60, [current], [10], 120)
            feed.rest(btc, 60, [current], [10], 180)
            self.assertEqual(emit.call_count, 3)
            feed.rest(btc, 60, [dict(current, time=60)], [20], 180)
            self.assertEqual(emit.call_args.kwargs['bars'][0]['time'], 60)
            feed.configure([perp])
            feed.receive(tick(180, 2, '4', 183000), False)
            self.assertEqual(emit.call_count, 4)
            feed.configure([])
            self.assertFalse(feed.sockets)

    def test_streamed_current_bar_and_rest_gap_use_independent_cursors(self):
        from unittest.mock import Mock
        symbol = 'BINANCE.BTCUSDT'
        emit = Mock()
        def fetch(path, **query):
            return [[query['startTime'] + i * 60000, 1, 2, 1, 2, 3, 0, 4, 2]
                    for i in range(query['limit'])]
        fetch = Mock(side_effect=fetch)
        live = LiveKlines(None, emit)
        plan = {'symbols':[symbol], 'barTimes':{symbol:{'60':60}}}
        collector = Collector(10, fetch, live)
        collector.configure(plan)
        with patch('binance_stream.MarketSocket.start'), patch('binance_stream.time.monotonic') as clock:
            clock.return_value = 10
            live.configure([symbol])
            live.receive(dict(e='kline', s='BTCUSDT', E=245000, k=dict(
                s='BTCUSDT', i='1m', t=240000, T=299999, n=1, x=False,
                o='1', h='2', l='1', c='1', v='1', q='1')), False)
            collector.candles(symbol, 60, 245)
            self.assertEqual([b['time'] for b in emit.call_args.kwargs['bars']], [60, 120, 180])
            collector.candles(symbol, 60, 246)
            self.assertEqual(fetch.call_count, 1)
            clock.return_value = 25
            collector.candles(symbol, 60, 260)
            self.assertEqual(fetch.call_args.kwargs['startTime'], 240000)
            self.assertEqual(emit.call_args.kwargs['bars'][0]['close'], 2)
            live.configure([])

    def test_rate_limit_covers_live_and_history_until_retry_after(self):
        limits = RateLimits()
        limited = HTTPError(BASE, 429, 'limited', {'Retry-After': '32'}, None)
        with patch('binance_provider.time.monotonic', return_value=10) as clock, \
                patch('binance_provider.time.sleep'), patch('binance_provider.emit'), \
                patch('binance_provider.proxy_request', side_effect=[limited, []]) as send:
            with self.assertRaises(HTTPError):
                request('aggTrades', proxy_url='proxy', rate_limits=limits)
            with self.assertRaises(URLError):
                request('klines', proxy_url='proxy', rate_limits=limits)
            self.assertEqual(send.call_count, 1)
            clock.return_value = 42
            self.assertEqual(request('klines', proxy_url='proxy', rate_limits=limits), [])

    def test_catalog_keeps_spot_and_linear_perpetual_rules_separate(self):
        spot = dict(symbol='BTCUSDT', status='TRADING', isSpotTradingAllowed=True,
                    quoteAsset='USDT', baseAsset='BTC', filters=[
                        dict(filterType='PRICE_FILTER', tickSize='0.01'),
                        dict(filterType='LOT_SIZE', minQty='.00001', maxQty='1000', stepSize='.00001'),
                        dict(filterType='MARKET_LOT_SIZE', minQty='0', maxQty='50', stepSize='0'),
                        dict(filterType='NOTIONAL', minNotional='5', applyMinToMarket=True,
                             maxNotional='10000000', applyMaxToMarket=False)])
        perp = dict(spot, contractType='PERPETUAL', marginAsset='USDT', filters=[
            dict(filterType='PRICE_FILTER', tickSize='0.10'),
            dict(filterType='LOT_SIZE', minQty='.001', maxQty='1000', stepSize='.001'),
            dict(filterType='MARKET_LOT_SIZE', minQty='.001', maxQty='25', stepSize='.001'),
            dict(filterType='MIN_NOTIONAL', notional='100')])
        def fetch(path, **params):
            self.assertEqual(path, 'exchangeInfo')
            if params == {'base': FUTURES_BASE}:
                return {'symbols': [perp, dict(perp, contractType='CURRENT_QUARTER'), dict(perp, marginAsset='USDC')]}
            self.assertEqual(params, {'permissions': 'SPOT'})
            return {'symbols': [spot, dict(spot, isSpotTradingAllowed=False), dict(spot, status='BREAK')]}
        with patch('binance_provider.emit') as emit:
            pending = {False, True}
            def partial(path, **params):
                if params.get('base') == FUTURES_BASE:
                    raise HTTPError(FUTURES_BASE, 451, 'unavailable', {}, None)
                return fetch(path, **params)
            self.assertFalse(catalog(partial, pending))
            self.assertEqual(pending, {True})
            self.assertTrue(catalog(fetch, pending))
            cash, future = [i for e in emit.call_args_list for i in e.kwargs.get('instruments', [])]
            self.assertEqual((cash['symbol'], cash['priceTick']), ('BINANCE.BTCUSDT', .01))
            self.assertEqual(cash['cryptoRules'], dict(step=.00001, min=.00001, max=50, minNotional=5))
            self.assertEqual((future['symbol'], future['priceTick']), ('BINANCE.BTCUSDT-PERP', .1))
            self.assertEqual(future['cryptoRules'], dict(step=.001, min=.001, max=25, minNotional=100))
            self.assertEqual(emit.call_args, call('catalog_complete'))

    def test_independent_books_and_perpetual_utc_day(self):
        spot, perp = 'BINANCE.BTCUSDT', 'BINANCE.BTCUSDT-PERP'
        def fetch(path, **params):
            if path == 'klines':
                self.assertEqual(params, dict(base=FUTURES_BASE, symbol='BTCUSDT', interval='1d',
                                              startTime=86400000, limit=1))
                return [[86400000, '1', '2', '1', '2', '.05', 0, '.10']]
            if params.get('base') != FUTURES_BASE:
                self.assertEqual(params, {'symbols': '["BTCUSDT"]'})
                return [dict(symbol='BTCUSDT', closeTime=120000, lastPrice='100', bidPrice='99', askPrice='101')]
            if params['symbol'] == 'BADUSDT':
                raise URLError('unavailable perpetual')
            self.assertEqual(params['symbol'], 'BTCUSDT')
            if path == 'ticker/bookTicker':
                return dict(symbol='BTCUSDT', time=119000, bidPrice='104', askPrice='106')
            self.assertEqual(path, 'ticker/24hr')
            return dict(symbol='BTCUSDT', closeTime=120000, lastPrice='105')
        collector = Collector(1, fetch)
        collector.configure({'symbols': [spot, perp]})
        with patch('binance_provider.emit') as emit:
            self.assertEqual(collector.quotes([spot, 'BINANCE.BADUSDT-PERP', perp]), 1)
            quotes = [q for e in emit.call_args_list for q in e.kwargs['quotes']]
            self.assertEqual([(q['symbol'], q['last'], q['bid'], q['ask'], q['time']) for q in quotes],
                             [(spot, 100, 99, 101, 120), (perp, 105, 104, 106, 119)])
            collector.candles(perp, 86400, 100000)
            self.assertEqual(emit.call_args.kwargs['bars'][0]['symbol'], perp)

    def test_empty_proxy_keeps_default_transport(self):
        with patch('binance_provider.urlopen', return_value=io.BytesIO(b'{"ok":true}')) as direct:
            self.assertEqual(request('exchangeInfo', proxy_url=''), {'ok': True})
            direct.assert_called_once_with(BASE + 'exchangeInfo?', timeout=12)

    def test_proxy_overrides_environment_without_credentials_in_arguments(self):
        proxy = 'socks5h://user:secret@proxy.example:1080'
        result = CompletedProcess([], 0, b'[\n{"lastPrice":"100"}\n]\n200\n')
        with patch.dict('os.environ', {'https_proxy': 'http://other', 'NO_PROXY': '*'}), \
                patch('binance_provider.subprocess.run', return_value=result) as send:
            self.assertEqual(request('ticker/24hr', symbol='BTCUSDT', proxy_url=proxy),
                             [{'lastPrice': '100'}])
            args = send.call_args.args[0]
            self.assertEqual(args[-1], BASE + 'ticker/24hr?symbol=BTCUSDT')
            self.assertNotIn('secret', ' '.join(args))
            self.assertEqual(args[args.index('--noproxy') + 1], '')
            self.assertEqual(send.call_args.kwargs['env']['https_proxy'], proxy)

    def test_proxy_failure_and_rate_limit_do_not_retry_directly(self):
        proxy = 'http://proxy.example:7890'
        with patch('binance_provider.urlopen') as direct, patch('binance_provider.emit'), \
                patch('binance_provider.time.sleep') as sleep, \
                patch('binance_provider.subprocess.run') as send:
            send.return_value = CompletedProcess([], 0, b'{}\n429\n32')
            with self.assertRaises(HTTPError) as error:
                request('klines', proxy_url=proxy)
            self.assertEqual(error.exception.code, 429)
            self.assertEqual(sleep.call_args_list, [call(30), call(2)])
            send.return_value = CompletedProcess([], 7, b'\n000\n')
            with self.assertRaises(URLError):
                request('exchangeInfo', proxy_url=proxy)
            self.assertEqual(send.call_count, 2)
            direct.assert_not_called()

    def test_overlapping_subscriptions_and_paged_backfill_share_cursors(self):
        calls = []
        def fetch(path, **params):
            calls.append(params)
            return [[params['startTime'] + i * 60000, '1', '3', '1', '2', '.5', 0, '1.25']
                    for i in range(params['limit'])]
        btc, eth = 'BINANCE.BTCUSDT', 'BINANCE.ETHUSDT'
        collector = Collector(1001, fetch)
        collector.configure({'symbols': [btc, btc], 'paper': [btc]})
        with patch('binance_provider.emit') as emit:
            collector.candles(btc, 60, 120000)
            self.assertEqual([r['limit'] for r in calls], [1000, 1])
            bar = emit.call_args.kwargs['bars'][0]
            self.assertEqual((bar['volume'], bar['amount']), (.5, 1.25))
            collector.configure({'symbols': [btc, eth], 'barTimes': {eth: {'60': 119940}}})
            collector.candles(btc, 60, 120060)
            collector.candles(eth, 60, 120060)
            self.assertEqual([(r['startTime'], r['limit']) for r in calls[2:]],
                             [(120000000, 2), (119940000, 3)])
            self.assertEqual(calls[-1]['timeZone'], '8')

    def test_sdk_spot_day_and_closed_minutes_ignore_domestic_weekends(self):
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'sdk'))
        from datetime import datetime
        from quant_sdk.calendar import TradingCalendar
        from quant_sdk.models import Instrument
        from quant_sdk.hub import aggregate_minutes, convert_bar, crypto_day
        btc = Instrument('BINANCE.BTCUSDT', 'crypto', .01)
        self.assertFalse(btc.tradable)
        start = int(datetime.fromisoformat('2026-12-05T00:00:00+08:00').timestamp())
        self.assertEqual(crypto_day('BINANCE.BTCUSDT-PERP', start), '2026-12-04')
        def minute(i, duration=60):
            return convert_bar(dict(symbol=btc.symbol, time=start + i * 60, duration=duration,
                                    open=1, high=1, low=1, close=1, volume=.1, amount=.2),
                               btc, TradingCalendar({}))
        bars = [minute(i) for i in range(5)]
        self.assertEqual(minute(0, 86400).end_time, start + 86400)
        combined = aggregate_minutes(bars, 300)
        self.assertEqual((combined.end_time, combined.trading_day, combined.amount),
                         (start + 300, '2026-12-05', 1))
