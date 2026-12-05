"""Synthetic exchange and account regressions. No network or trading credentials."""
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'sdk'), str(ROOT / 'worker')]
from quant_sdk import Bar, Dataset, Fees, Instrument, RunConfig, Strategy, backtest, live
from quant_sdk.hub import event_for
from quant_sdk.runtime import Runner
from strategy_prepare import prepare

START = 1796428800
SPOT = 'BINANCE.BTCUSDT'
PERP = SPOT + '-PERP'
RULES = dict(step=.001, min=.001, max=100, minNotional=1)


def instrument(symbol):
    return Instrument(symbol, 'crypto', .01, fees=Fees(rate=.001), crypto_rules=RULES, default_leverage=2)


def minute(symbol, n, *, volume=10, mark=10000, funding=()):
    bar = Bar(symbol, START + n * 60, START + (n + 1) * 60, '2026-12-05', 60,
              10000, 10001, 9999, 10000, volume, mark_ohlc=(mark,) * 4 if symbol == PERP else None,
              funding=funding)
    return event_for(bar)


class Orders(Strategy):
    def on_start(self, ctx):
        ctx.data.subscribe(ctx.params['symbol'], 60)

    def on_bar(self, ctx, bar):
        i = ctx.state.get('i', 0)
        ctx.state['i'] = i + 1
        actions = ctx.params['actions']
        if i < len(actions) and actions[i] is not None:
            target, leverage = actions[i]
            ctx.orders.target_position(bar.symbol, target, leverage=leverage)


class CryptoExecution(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.config = RunConfig(initial_cash=1000, participation_rate=1)

    def calculate(self, symbol, actions, events):
        data = Dataset([instrument(symbol)], events)
        params = dict(symbol=symbol, actions=actions)
        historical = backtest.run(Orders(), data, params=params, config=self.config, output_dir=self.tmp.name)
        monitor = live.run(Orders(), data.events, instruments=data.instruments, mode='paper', params=params,
                           config=self.config, output_dir=self.tmp.name)
        self.assertEqual(historical['status'], 'succeeded', historical['message'])
        for key in ('fills', 'trades', 'account', 'equity_curve', 'signals', 'orders'):
            self.assertEqual(historical[key], monitor[key], key)
        return historical

    def test_fractional_spot_partial_fills_and_round_trip(self):
        events = [minute(SPOT, i, volume=.0019) for i in range(8)]
        run = self.calculate(SPOT, [(.003, None), None, None, (0, None)], events)
        self.assertEqual([f['quantity'] for f in run['fills']], [.001] * 3 + [-.001] * 3)
        self.assertEqual(run['account']['positions'], {})
        self.assertAlmostEqual(run['account']['cash'], 999.94)
        self.assertAlmostEqual(run['equity_curve'][1]['available'], 989.99)

    def test_single_tick_candle_can_fill_at_its_only_price(self):
        events = [event_for(replace(minute(SPOT, i).payload, open=.35, high=.35, low=.35, close=.35))
                  for i in range(2)]
        run = self.calculate(SPOT, [(4, None)], events)
        self.assertEqual([f['price'] for f in run['fills']], [.35])

    def test_perpetual_funding_reversal_and_stable_checkpoint(self):
        at = START + 2 * 60
        events = [minute(PERP, i, funding=[(at + .001, .01, 10000)] if i == 2 else ()) for i in range(6)]
        actions = [(-.002, 5), None, (.001, 3), (0, None)]
        run = self.calculate(PERP, actions, events)
        self.assertEqual([f['leverage'] for f in run['fills']], [5, 5, 3, 3])
        self.assertAlmostEqual(run['equity_curve'][1]['margin'], 4)
        self.assertAlmostEqual(run['account']['funding_total'], .2)
        self.assertAlmostEqual(run['account']['cash'], 1000.14)
        self.assertAlmostEqual(sum(t['net_pnl'] for t in run['trades']), .14)
        for split in (2, 3):
            first = Runner(Orders(), [instrument(PERP)], params=dict(symbol=PERP, actions=actions), mode='paper',
                           config=self.config, output_dir=self.tmp.name)
            for event in events[:split]:
                first.process(event)
            checkpoint = first.checkpoint()
            first.journal.close()
            resumed = Runner.restore(Orders(), checkpoint, output_dir=self.tmp.name)
            for event in events[split - 1:]:
                resumed.process(event)
            actual = resumed.finish()
            for key in ('account', 'trades', 'fills'):
                self.assertEqual(actual[key], run[key])

    def test_mark_price_liquidation_caps_gap_loss_at_isolated_collateral(self):
        events = [minute(PERP, 0), minute(PERP, 1), minute(PERP, 2, mark=5000)]
        run = self.calculate(PERP, [(.01, 10)], events)
        trade, = run['trades']
        self.assertEqual(trade['exit_reason'], 'isolated_liquidation')
        self.assertGreater(trade['insurance_credit'], 0)
        self.assertAlmostEqual(run['account']['cash'], 989.9)
        self.assertAlmostEqual(trade['net_pnl'], -10.1)

    def test_rejections_and_missing_mark_data(self):
        for symbol, actions, error in [
            (SPOT, [(-.001, None)], 'nonnegative'), (SPOT, [(.001, 5)], 'only supported'),
            (PERP, [(.0011, None)], 'step'), (PERP, [(.001, 0)], 'leverage'),
            (PERP, [(.002, 2), (.004, 3)], 'same-side')]:
            run = backtest.run(Orders(), Dataset([instrument(symbol)], [minute(symbol, i) for i in range(3)]),
                               params=dict(symbol=symbol, actions=actions), config=self.config, output_dir=self.tmp.name)
            self.assertEqual(run['status'], 'failed')
            self.assertIn(error, run['message'])
        invalid = event_for(replace(minute(PERP, 0).payload, mark_ohlc=None))
        run = backtest.run(Orders(), Dataset([instrument(PERP)], [invalid]), params=dict(symbol=PERP, actions=[]),
                           output_dir=self.tmp.name)
        self.assertIn('缺少', run['message'])

    def test_quantity_and_notional_are_validated_on_order_not_partial_fill(self):
        # Minimum is a placement filter. Small partial fills of a valid order are allowed.
        item = replace(instrument(SPOT), crypto_rules={**RULES, 'minNotional': 15})
        data = Dataset([item], [minute(SPOT, i, volume=.001) for i in range(5)])
        run = backtest.run(Orders(), data, params=dict(symbol=SPOT, actions=[(.001, None), (.002, None)]),
                           config=self.config, output_dir=self.tmp.name)
        self.assertEqual(run['orders'][0]['reason'], 'CRYPTO_MIN_NOTIONAL')
        self.assertEqual([f['quantity'] for f in run['fills']], [.001, .001])

    def test_frozen_weekend_snapshot_uses_exchange_rules_and_no_network(self):
        raw = dict(engine='binance', mappings={}, instruments={PERP: dict(kind='crypto', priceTick=.1, cryptoRules=RULES)},
                   config=dict(symbol=PERP, benchmark_symbol=None, start=START, end=START + 120,
                               duration=60, crypto=dict(leverage=4), rules=dict(fees=dict(rate=.001))),
                   bars=[dict(symbol=PERP, time=START + i * 60, duration=60, open=10, close=10,
                              high=10, low=10, volume=.01, mark_ohlc=[10]*4, funding=[]) for i in range(2)])
        data = prepare(raw)
        self.assertEqual(data.instruments[0].default_leverage, 4)
        self.assertEqual(len(data.events), 2)
        self.assertEqual(data.metadata['account_currency'], 'USDT')
