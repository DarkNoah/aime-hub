from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT/'sdk'), str(ROOT/'worker')]
from quant_sdk import DataView, Event, Instrument
from quant_sdk.alpha import ExpressionFactor
from quant_sdk.hub import aggregate_minutes, convert_bar
from factor_analysis import analyze, closed_bars, performance


def formula(expression, family='crypto'):
    return type('TestFactor', (ExpressionFactor,), dict(family=family, expression=expression))()


START = int(datetime(2026, 1, 3, tzinfo=timezone.utc).timestamp())
SPOT = 'BINANCE.BTCUSDT'
PERP = SPOT + '-PERP'


def row(s, i, period=3600, multiplier=1):
    p = 100 * (1+0.00001*multiplier)**i
    return dict(symbol=s, duration=period, time=START+i*period, open=p, close=p+multiplier*.01,
                high=p+1, low=p-1, volume=10, amount=10*p, taker_buy=6, funding_rate=.0002,
                spot_close=p-.1, open_interest=100+i)


class CryptoFactorsTest(unittest.TestCase):
    def test_weekend_day_boundaries_and_finality(self):
        for symbol, offset in [(SPOT, 28800), (PERP, 0)]:
            first = dict(row(symbol,0,86400), time=START-offset)
            self.assertEqual(closed_bars([first], START-offset+86399), [])
            bar, = closed_bars([first], START-offset+86400)
            self.assertEqual(bar.trading_day, '2026-01-03')
            self.assertEqual(bar.end_time, START-offset+86400)
            self.assertEqual(bar.vwap, 100)
            self.assertIsNone(replace(bar,volume=0,vwap=None).vwap)
            self.assertIsNone(replace(bar,amount=None,vwap=None).vwap)
            self.assertIsNone(replace(bar,symbol='SHFE.test',vwap=None).vwap)

    def test_strategy_value_and_intraday_panel(self):
        for symbol in (SPOT, PERP):
            instrument = Instrument(symbol, 'crypto', .1, tradable=False)
            data = DataView([instrument])
            bars = [convert_bar(row(symbol,i), instrument, None) for i in range(7)]
            for i,b in enumerate(bars):
                data._apply(Event(str(i),b.end_time,b))
            ctx = SimpleNamespace(data=data)
            for expr, expected in [('vwap',bars[-1].open),('taker_buy/(volume-taker_buy)',1.5),
                    ('close/delay(close,1)',bars[-1].close/bars[-2].close)]:
                f = formula(expr, 'crypto' if 'taker' in expr else 'qlib158')
                self.assertAlmostEqual(f.value(ctx, symbol, 3600),expected)
                self.assertAlmostEqual(f.evaluate_panel({symbol:bars}).iloc[-1,0],expected)
            if symbol==PERP:
                for expr, expected in [('funding_rate', .0002),('open_interest/delay(open_interest,1)-1',106/105-1),
                        ('close/spot_close-1',bars[-1].close/bars[-1].spot_close-1)]:
                    self.assertAlmostEqual(formula(expr).value(ctx,symbol,3600),expected)
            else:
                with self.assertRaises(ValueError):
                    formula('funding_rate').value(ctx,symbol,3600)
            self.assertIsNone(formula('delay(close,1)','qlib158').evaluate([bars[0],bars[2]]))
            with self.assertRaisesRegex(ValueError,'周期'):
                f.evaluate_panel({symbol:[bars[0],replace(bars[1],duration=60)]})
            with self.assertRaisesRegex(ValueError,'日历'):
                f.evaluate_panel({SPOT:[],PERP:[]})

    def test_minute_aggregation_and_missing_data(self):
        bars = closed_bars([row(PERP,i,60) for i in range(5)],START+300,60)
        result = aggregate_minutes(bars,300)
        self.assertAlmostEqual(result.vwap,sum(b.amount for b in bars)/50)
        self.assertEqual(result.taker_buy,30)
        self.assertEqual(result.open_interest,104)
        with self.assertRaisesRegex(ValueError,'spot_close'):
            formula('close/spot_close-1').evaluate([replace(result,spot_close=None)])
        self.assertIsNone(formula('taker_buy/(volume-taker_buy)').evaluate([replace(result,taker_buy=50)]))

    def test_intraday_report_holding_and_annualization(self):
        symbols = ['BINANCE.'+pair+'USDT' for pair in ['BTC','ETH','SOL']]
        config = dict(symbols=symbols, start='2026-01-03',end='2026-01-03',groups=3,
                      holding_days=2,direction=1,duration=3600)
        bars = closed_bars([row(s,i,3600,j+1) for j,s in enumerate(symbols) for i in range(-8,16)],START+57600,3600)
        report = analyze(formula('rank(close-open)','worldquant101'),bars,config,{})
        self.assertEqual(report['metrics']['observations'],21)
        self.assertEqual(report['metrics']['periods'],11)
        self.assertEqual(report['curve'][0]['time'], START-7*3600)
        self.assertEqual(report['curve'][1]['time'], START-5*3600)
        self.assertAlmostEqual(report['groups'][0]['annual_return'],1.00001**(365*24)-1)
        self.assertEqual(len(set(p['time'] for p in report['ic'])),21)
        self.assertIn('23:00:00+08:00',report['latest'][0]['day'])
        self.assertIsNone(performance([.1],1,525600)['annual_return'])
        missing = analyze(formula('rank(close-open)','worldquant101'),
                          [b for b in bars if b.time!=START+3600],config,{})
        self.assertLess(missing['metrics']['periods'],11)
