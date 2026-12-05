import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
from binance_provider import Collector


class BinanceTest(unittest.TestCase):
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
