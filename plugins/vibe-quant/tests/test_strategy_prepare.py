import importlib.util
import json
from datetime import datetime
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'sdk'))
from quant_sdk import Bar, DataError, Dataset, Roll, RunConfig, Strategy, backtest

spec = importlib.util.spec_from_file_location('strategy_prepare', ROOT / 'worker/strategy_prepare.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
MAIN = 'KQ.m@CFFEX.IM'


class PrepareTest(unittest.TestCase):
    def fixture(self, model, signal=MAIN):
        start = 1792373400  # 2026-10-19 09:30 Asia/Shanghai
        return {
            'engine': 'tqsdk', 'mappings': {},
            'instruments': {signal: {'symbol': signal, 'kind': 'continuous', 'priceTick': .2}},
            'config': {
                'symbol': signal, 'benchmark_symbol': signal, 'duration': 60,
                'execution_model': model, 'start': start, 'end': start + 120,
                'calendar': {'2026-10-19': True},
                'rules': {'multiplier': 200, 'margin_rate': .12, 'lot_size': 1, 't_plus_one': False,
                          'fees': {'per_unit': 20}},
            },
            'bars': [{'symbol': signal, 'duration': 60, 'time': start + i * 60,
                      'open': 6000, 'high': 6010, 'low': 5990, 'close': 6005, 'volume': 1000}
                     for i in range(2)],
        }

    def test_proxy_keeps_raw_catalog_and_manifest_identifies_approximation(self):
        raw = self.fixture('continuous_price')
        dataset = module.prepare(raw)
        self.assertEqual(raw['instruments'][MAIN]['kind'], 'continuous')
        self.assertEqual(len(dataset.instruments), 1)
        item = dataset.instruments[0]
        self.assertEqual((item.symbol, item.kind, item.tradable), (MAIN, 'future', True))
        self.assertEqual(item.fees.per_unit, 20)
        self.assertEqual(len(dataset.events), 2)
        self.assertTrue(all(isinstance(e.payload, Bar) and e.payload.symbol == MAIN for e in dataset.events))
        with tempfile.TemporaryDirectory() as directory:
            result = backtest.run(Strategy(), dataset, config=RunConfig(start=raw['config']['start']), output_dir=directory)
            self.assertEqual(result['status'], 'succeeded', result['message'])
            manifest = json.loads((Path(directory) / result['run_id'] / 'manifest.json').read_text())
            self.assertEqual(manifest['execution_model'], 'continuous_price')
            self.assertEqual(manifest['simulated_execution_symbol'], MAIN)

    def test_actual_contract_mode_still_requires_mapping(self):
        with self.assertRaises(KeyError):
            module.prepare(self.fixture('actual_contract'))

    def near_fixture(self, product, model):
        symbol = 'NEAR@CFFEX.' + product
        raw = self.fixture(model, symbol)
        if model == 'actual_contract':
            contract = 'CFFEX.' + product + '2611'
            raw['instruments'][contract] = {'symbol': contract, 'kind': 'future', 'priceTick': .2}
            raw['mappings'][symbol] = [{'time': raw['config']['start'], 'underlying': contract}]
            raw['bars'] += [{**bar, 'symbol': contract} for bar in raw['bars']]
            raw['near_execution_minutes'] = 2
        return raw

    def test_near_weekend_start_uses_first_session_and_still_checks_each_close(self):
        for product in ('IM', 'IH', 'IF'):
            with self.subTest(product=product):
                raw = self.near_fixture(product, 'actual_contract')
                first = raw['config']['start']
                raw['config']['start'] -= 2 * 86400
                data = module.prepare(raw)
                roll = data.events[0].payload
                self.assertIsInstance(roll, Roll)
                self.assertEqual((roll.time, roll.contract), (first, 'CFFEX.' + product + '2611'))
                self.assertEqual(data.metadata['near_execution_minutes'], 2)
                raw['bars'].pop()
                with self.assertRaisesRegex(DataError, 'Missing actual-contract execution bar'):
                    module.prepare(raw)

    def test_near_hour_before_lunch_uses_the_1129_execution_minute(self):
        raw = self.near_fixture('IF', 'actual_contract')
        hour = raw['config']['start'] + 90 * 60
        raw['config'].update(duration=3600, end=hour + 1800)
        raw['bars'] = [dict(raw['bars'][0], time=hour, duration=3600),
                       dict(raw['bars'][-1], time=hour + 29 * 60)]
        data = module.prepare(raw)
        self.assertEqual([e.available_at for e in data.events if isinstance(e.payload, Bar)],
                         [hour + 1800, hour + 1800])

    def test_near_resolves_and_fills_the_contract_active_when_the_signal_arrives(self):
        raw = self.near_fixture('IM', 'actual_contract')
        config = raw['config']
        signal = config['symbol']
        friday = config['start'] - 3 * 86400
        config['calendar']['2026-10-16'] = True
        config['start'] = friday
        expiry = 'CFFEX.IM2610'
        raw['mappings'][signal].insert(0, {'time': friday, 'underlying': expiry})
        raw['instruments'][expiry] = {'symbol': expiry, 'kind': 'future', 'priceTick': .2}
        raw['bars'] += [dict(bar, time=bar['time'] - 3 * 86400,
                             symbol=signal if bar['symbol'] == signal else expiry)
                        for bar in raw['bars']]
        raw['near_execution_minutes'] = 4

        class SelectNear(Strategy):
            def on_start(self, ctx):
                ctx.data.subscribe(signal, 60)

            def on_bar(self, ctx, bar):
                ctx.orders.target_position(ctx.data.resolve_contract(bar.symbol), 1)

        with tempfile.TemporaryDirectory() as directory:
            result = backtest.run(SelectNear(), module.prepare(raw), output_dir=directory,
                                  config=RunConfig(initial_cash=1_000_000, start=friday, end=config['end']))
            self.assertEqual(result['status'], 'succeeded', result['message'])
            self.assertEqual([fill['symbol'] for fill in result['fills']], [expiry, 'CFFEX.IM2611'])
            manifest = json.loads((Path(directory) / result['run_id'] / 'manifest.json').read_text())
            self.assertEqual(manifest['near_execution_minutes'], 4)

    def test_near_price_and_points_do_not_require_mappings(self):
        for product in ('IM', 'IH', 'IF'):
            for model in ('continuous_price', 'points'):
                with self.subTest(product=product, model=model):
                    data = module.prepare(self.near_fixture(product, model))
                    self.assertEqual(data.metadata['simulated_execution_symbol'], 'NEAR@CFFEX.' + product)
                    self.assertEqual(len(data.events), 2)
                    self.assertTrue(data.instruments[0].tradable)
        replay = module.prepare(self.near_fixture('IC', 'continuous_price'), monitor_replay=True)
        self.assertEqual(replay.metadata['simulated_execution_symbol'], 'NEAR@CFFEX.IC')
        with self.assertRaisesRegex(ValueError, 'supported near-month index'):
            module.prepare(self.near_fixture('IC', 'continuous_price'))

    def test_expanded_window_keeps_available_bars_and_requested_bounds(self):
        raw = self.fixture('continuous_price')
        expected = module.prepare(raw).events
        raw['config']['start'] -= 366 * 86400
        raw['config']['end'] += 366 * 86400
        dataset = module.prepare(raw)
        self.assertEqual(dataset.events, expected)
        self.assertEqual(dataset.metadata['start'], raw['config']['start'])
        self.assertEqual(dataset.metadata['end'], raw['config']['end'])

    def test_default_calendar_does_not_require_dates_without_data(self):
        raw = self.fixture('continuous_price')
        raw['config'].pop('calendar')
        raw['config']['start'] -= 2 * 366 * 86400
        raw['config']['end'] += 2 * 366 * 86400
        def is_holiday(day):
            if day.isoformat() != '2026-10-19':
                raise NotImplementedError('Holiday data unavailable')
            return False
        with patch.dict(sys.modules, {'chinese_calendar': SimpleNamespace(is_holiday=is_holiday)}):
            dataset = module.prepare(raw)
        self.assertEqual(len(dataset.events), 2)
        self.assertEqual(dataset.metadata['calendar']['days'], {'2026-10-19': True})

    def test_default_calendar_resolves_friday_night_to_monday(self):
        raw = self.fixture('continuous_price')
        raw['config'].pop('calendar')
        start = datetime.fromisoformat('2026-10-23T21:00:00+08:00').timestamp()
        raw['config'].update(start=start, end=start + 120)
        for i, bar in enumerate(raw['bars']):
            bar['time'] = start + i * 60
        with patch.dict(sys.modules, {'chinese_calendar': SimpleNamespace(is_holiday=lambda day: False)}):
            dataset = module.prepare(raw)
        self.assertEqual({event.payload.trading_day for event in dataset.events}, {'2026-10-26'})
        self.assertEqual(dataset.metadata['calendar']['days'], {
            '2026-10-24': False, '2026-10-25': False, '2026-10-26': True,
        })

    def test_default_calendar_includes_observed_contract_mapping_before_bars(self):
        raw = self.fixture('actual_contract')
        raw['config'].pop('calendar')
        raw['config']['start'] = datetime.fromisoformat('2026-10-16T09:30:00+08:00').timestamp()
        contract = 'CFFEX.IM2611'
        raw['instruments'][contract] = {'symbol': contract, 'kind': 'future', 'priceTick': .2}
        raw['mappings'][MAIN] = [{'time': raw['config']['start'], 'underlying': contract}]
        raw['bars'] += [{**bar, 'symbol': contract} for bar in raw['bars']]
        with patch.dict(sys.modules, {'chinese_calendar': SimpleNamespace(is_holiday=lambda day: False)}):
            dataset = module.prepare(raw)
        self.assertEqual(len(dataset.events), 5)
        self.assertEqual(dataset.metadata['calendar']['days'], {'2026-10-16': True, '2026-10-19': True})

    def test_unknown_calendar_date_with_actual_data_still_fails(self):
        raw = self.fixture('continuous_price')
        raw['config'].pop('calendar')
        def is_holiday(day):
            raise NotImplementedError('Holiday data unavailable')
        with patch.dict(sys.modules, {'chinese_calendar': SimpleNamespace(is_holiday=is_holiday)}):
            with self.assertRaisesRegex(NotImplementedError, 'Holiday data unavailable'):
                module.prepare(raw)

    def test_empty_requested_window_has_a_specific_data_error(self):
        raw = self.fixture('continuous_price')
        raw['config'].pop('calendar')
        raw['config']['start'] = raw['config']['end']
        raw['config']['end'] += 86400
        with self.assertRaisesRegex(ValueError, '所选回测区间内没有可用行情'):
            module.prepare(raw)

    def test_fee_modes_survive_preparation_and_saved_dataset(self):
        for mode in ('fixed', 'rate', 'combined'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                raw = self.fixture('continuous_price')
                raw['config']['rules']['fees'].update(mode=mode, rate=.001, close_today_per_unit=0)
                dataset = module.prepare(raw)
                item = dataset.instruments[0]
                self.assertEqual(item.fees.mode, mode)
                self.assertEqual(item.fees.per_unit, 20)
                self.assertEqual(item.fees.close_today_per_unit, 0)
                path = Path(directory) / 'dataset.json'
                dataset.save(path)
                loaded = Dataset.load(path)
                self.assertEqual(loaded.instruments[0].fees, item.fees)
                self.assertEqual(loaded.fingerprint, dataset.fingerprint)

    def test_invalid_proxy_catalog_is_rejected(self):
        raw = self.fixture('continuous_price')
        raw['instruments'][MAIN]['kind'] = 'future'
        with self.assertRaisesRegex(ValueError, 'requires a main continuous series'):
            module.prepare(raw)


if __name__ == '__main__':
    unittest.main()
