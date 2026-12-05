import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
from binance_indicators import OptionChains, TradeMinutes, historical_windows
from binance_provider import Indicators


class BinanceIndicatorsTest(unittest.TestCase):
    def test_historical_recovery_skips_covered_minutes_and_bounds_last_id_page(self):
        symbol = 'BINANCE.ETHUSDT'
        partial = dict(symbol=symbol,time=120,through=121,lastId=19,prices=[1],buys=[.1],sells=[0])
        windows = historical_windows(symbol, 60, 240, dict(complete=[180], partial=[partial]))
        first, second = windows
        self.assertEqual([(w.minute,w.end) for w in windows],[(120,180),(60,120)])
        fetch = Mock(side_effect=[[{'a':21}], [dict(a=20,T=150000,p='1',q='.25',m=True)]])
        with patch('binance_indicators.emit') as emit:
            self.assertFalse(first.poll(fetch))
            self.assertEqual(fetch.call_args.kwargs,dict(symbol='ETHUSDT',fromId=20,limit=1))
            row = emit.call_args.kwargs['tradeMinutes'][0]
            self.assertEqual((row['through'],row['buys'],row['sells']), (180,[.1],[.25]))
            self.assertFalse(second.poll(lambda *a,**kw: []))
            self.assertEqual(emit.call_args.kwargs['tradeMinutes'][0]['prices'],[])
    def test_page_boundary_restart_and_duplicate_subscription(self):
        symbol = 'BINANCE.BTCUSDT'
        def trade(i, t, maker):
            return dict(a=i, T=t, p='100', q='0.125', m=maker)
        fetch = Mock(side_effect=[[trade(7, 61000, False), trade(8, 61000, True)],
                                  [trade(8, 61000, True), trade(9, 122000, False)]])
        with patch('binance_indicators.PAGE', 2), patch('binance_indicators.emit') as emit:
            first = TradeMinutes(symbol, 60)
            self.assertTrue(first.poll(fetch))
            partial = emit.call_args.kwargs['tradeMinutes'][0]
            self.assertEqual((partial['buys'], partial['sells']), ([.125], [.125]))
            resumed = TradeMinutes(symbol, 60, partial)
            resumed.poll(fetch)
            self.assertEqual(fetch.call_args.kwargs['fromId'], 9)
            closed, latest = emit.call_args.kwargs['tradeMinutes']
            self.assertEqual((closed['through'], closed['buys'], closed['sells']), (120, [.125], [.125]))
            self.assertEqual((latest['through'], latest['lastId'], latest['buys']), (122, 9, [.125]))
            with self.assertRaises(ValueError):
                resumed.poll(lambda *a, **kw: [trade(11, 122001, False)])
            self.assertEqual(resumed.last_id, 9)
        collector = Indicators(100)
        collector.configure(dict(symbols=[symbol], paper=[symbol]))
        cursor = collector.trades[symbol]
        collector.configure(dict(symbols=[symbol, symbol], paper=[]))
        self.assertIs(collector.trades[symbol], cursor)

    def test_underlyings_share_catalog_and_marks_with_separate_expiry_oi(self):
        now = 1796515200
        options = [dict(symbol=f'{asset}-{i}-100-C', side='CALL', underlying=asset+'USDT',
                        expiryDate=(now+i*86400)*1000, unit='0.1', strikePrice='100')
                   for asset in ('BTC', 'ETH') for i in range(1,4)]
        calls = []
        def fetch(path, **params):
            calls.append((path, params))
            if path == 'exchangeInfo':
                return {'optionSymbols':options}
            if path == 'mark':
                return [dict(symbol=o['symbol'], gamma='.002', delta='.5', markIV='.6', markPrice='4') for o in options]
            if path == 'index':
                return dict(indexPrice='100', time=now*1000)
            return [dict(symbol=o['symbol'], sumOpenInterest='25', timestamp=now*1000)
                    for o in options if o['underlying']==params['underlyingAsset']+'USDT']
        source = OptionChains(fetch)
        with patch('binance_indicators.time.time', return_value=now+1.25):
            for asset in ('BTC','ETH'):
                frame = source.snapshot('BINANCE.'+asset+'USDT', now)
                self.assertEqual(frame['time'], now+2)
                self.assertEqual(len(frame['chain']), 2)
                leg = frame['chain'][0]
                self.assertEqual((leg['oi'],leg['multiplier'],leg['gamma']), (25,.1,.002))
        self.assertEqual([p for p,_ in calls].count('mark'),1)
        self.assertEqual([p for p,_ in calls].count('exchangeInfo'),1)
        self.assertEqual(len({(p['underlyingAsset'],p['expiration']) for k,p in calls if k=='openInterest'}),4)

    def test_failed_bulk_request_is_shared_for_this_minute(self):
        fetch = Mock(side_effect=OSError('unavailable'))
        source = OptionChains(fetch)
        with self.assertRaises(OSError):
            source.snapshot('BINANCE.BTCUSDT',120)
        with self.assertRaises(ValueError):
            source.snapshot('BINANCE.ETHUSDT',121)
        self.assertEqual(fetch.call_count,1)
