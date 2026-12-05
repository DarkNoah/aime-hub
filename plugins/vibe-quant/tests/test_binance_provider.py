import io
import sys
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from urllib.error import HTTPError, URLError
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
from binance_provider import BASE, Collector, request


class BinanceTest(unittest.TestCase):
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
        from quant_sdk.hub import aggregate_minutes, convert_bar
        btc = Instrument('BINANCE.BTCUSDT', 'crypto', .01)
        self.assertFalse(btc.tradable)
        start = int(datetime.fromisoformat('2026-12-05T00:00:00+08:00').timestamp())
        def minute(i, duration=60):
            return convert_bar(dict(symbol=btc.symbol, time=start + i * 60, duration=duration,
                                    open=1, high=1, low=1, close=1, volume=.1, amount=.2),
                               btc, TradingCalendar({}))
        bars = [minute(i) for i in range(5)]
        self.assertEqual(minute(0, 86400).end_time, start + 86400)
        combined = aggregate_minutes(bars, 300)
        self.assertEqual((combined.end_time, combined.trading_day, combined.amount),
                         (start + 300, '2026-12-05', 1))
