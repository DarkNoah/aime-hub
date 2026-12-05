"""Opt-in SDK integration using public Binance prices, exchange filters and funding."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

PLUGIN = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(PLUGIN / 'worker'), str(PLUGIN / 'sdk')]
from binance_provider import BASE, FUTURES_BASE, market_instruments, request
from common import bar
from quant_sdk import RunConfig, Strategy, backtest, live
from strategy_prepare import prepare


class RoundTrip(Strategy):
    def on_start(self, ctx):
        ctx.data.subscribe(ctx.params['symbol'], 60)

    def on_bar(self, ctx, candle):
        index = ctx.state.get('count', 0)
        ctx.state['count'] = index + 1
        if index == 0:
            if candle.symbol.endswith('-PERP'):
                ctx.orders.target_position(candle.symbol, -0.01, leverage=5)
            else:
                ctx.orders.target_position(candle.symbol, 0.01)
        if index == 3:
            ctx.orders.target_position(candle.symbol, 0)


@unittest.skipUnless(os.environ.get('VIBE_QUANT_TEST_BINANCE_PROXY'), 'requires an explicit public-market proxy')
class BinancePublicStrategy(unittest.TestCase):
    def test_public_funding_window(self):
        proxy = os.environ['VIBE_QUANT_TEST_BINANCE_PROXY']
        end_ms = (int(time.time()) - 600) * 1000
        rates = request('fundingRate', base=FUTURES_BASE, proxy_url=proxy, symbol='BTCUSDT',
                        startTime=end_ms - 86400000, endTime=end_ms)
        funding = rates[-1]
        start = int(funding['fundingTime']) // 60000 * 60 - 120
        end = start + 300
        for perpetual, base in [(False, BASE), (True, FUTURES_BASE)]:
            symbol = 'BINANCE.BTCUSDT' + ('-PERP' if perpetual else '')
            with self.subTest(symbol=symbol), tempfile.TemporaryDirectory() as output:
                info = request('exchangeInfo', base=base, proxy_url=proxy, **({} if perpetual else {'symbol': 'BTCUSDT'}))
                instrument = next(i for i in market_instruments(info['symbols'], perpetual) if i['symbol'] == symbol)
                rows = request('klines', base=base, proxy_url=proxy, symbol='BTCUSDT', interval='1m',
                               startTime=start * 1000, endTime=end * 1000 - 1)
                bars = [bar(symbol, 60, row[0] // 1000, dict(zip(('open','high','low','close','volume'), row[1:6])))
                        for row in rows]
                self.assertEqual(len(bars), 5)
                if perpetual:
                    # Exercise the actual server transport, cache and settlement-minute parser.
                    code = """
                        import { readFileSync } from 'node:fs';
                        import { PerpetualMinutes } from './server/binance/perpetual-minutes.ts';
                        import { demoTransport } from './server/paper-trading/binance-demo.ts';
                        const bars = JSON.parse(readFileSync(0, 'utf8'));
                        const source = new PerpetualMinutes(demoTransport(process.env.VIBE_QUANT_TEST_BINANCE_PROXY));
                        await source.enrich(bars, bars.at(-1).time + 60, new AbortController().signal);
                        console.log(JSON.stringify(bars));
                    """
                    result = subprocess.run(['node', '--import', 'tsx', '--input-type=module', '-e', code],
                                            cwd=PLUGIN, input=json.dumps(bars), text=True, capture_output=True)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    bars = json.loads(result.stdout)
                    self.assertEqual(sum(len(b['funding']) for b in bars), 1)
                data = prepare(dict(engine='binance', mappings={}, instruments={symbol: instrument}, bars=bars,
                                    config=dict(symbol=symbol, benchmark_symbol=None, start=start, end=end, duration=60,
                                                rules=dict(fees=dict(rate=.0005 if perpetual else .001)))))
                kwargs = dict(config=RunConfig(initial_cash=100000), params=dict(symbol=symbol), output_dir=output)
                historical = backtest.run(RoundTrip(), data, **kwargs)
                monitored = live.run(RoundTrip(), data.events, instruments=data.instruments, mode='paper', **kwargs)
                self.assertEqual(historical['status'], 'succeeded', historical['message'])
                self.assertEqual(monitored['status'], 'succeeded', monitored['message'])
                for key in ('orders', 'fills', 'trades', 'account', 'equity_curve'):
                    self.assertEqual(historical[key], monitored[key], key)
                self.assertEqual(len(historical['fills']), 2)
                self.assertEqual(historical['account']['positions'], {})
                if perpetual:
                    self.assertEqual(historical['fills'][0]['leverage'], 5)
                    self.assertAlmostEqual(historical['account']['funding_total'],
                                           .01 * float(funding['markPrice']) * float(funding['fundingRate']))
