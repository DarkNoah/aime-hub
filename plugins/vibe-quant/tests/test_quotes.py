import asyncio
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
import tq_provider


class Row(dict):
    __getattr__ = dict.__getitem__


class QuotesTest(unittest.TestCase):
    def test_catalog_keeps_actual_futures_and_option_multipliers(self):
        rows = [dict(instrument_id='CFFEX.IM2612', instrument_name='IM', ins_class='FUTURE', volume_multiple=200),
                dict(instrument_id='CFFEX.MO2612-P-7000', instrument_name='MO', ins_class='OPTION', volume_multiple=100),
                dict(instrument_id='SSE.000852', instrument_name='CSI', ins_class='INDEX')]
        api = Mock()
        api.query_quotes = AsyncMock(return_value=[r['instrument_id'] for r in rows])
        api.query_symbol_info = AsyncMock(return_value=SimpleNamespace(to_dict=lambda _: rows))
        with patch.object(tq_provider, 'emit') as emit:
            asyncio.run(tq_provider.load_catalog(api))
        future, option, index = emit.call_args_list[0].kwargs['instruments']
        self.assertEqual((future['volumeMultiple'], option['volumeMultiple']), (200, 100))
        self.assertEqual(index['assetClass'], 'index')

    def collect_tq_quotes(self, snapshots):
        item = Row(datetime='2026-10-23 09:30:00', underlying_symbol='', ins_class='FUTURE',
                   trading_time=SimpleNamespace(day=[], night=[]), last_price=8000,
                   pre_close=7950, open=7960, volume=12345, open_interest=54321,
                   bid_price1=7999.8, ask_price1=8000.2)
        updates = iter(snapshots)
        events = []

        def advance(**kwargs):
            snapshot = next(updates)
            item.pop('highest', None)
            item.pop('lowest', None)
            item.update(snapshot)

        def emit(kind, **payload):
            if kind == 'data':
                events.extend(json.loads(json.dumps(payload['quotes'], allow_nan=False)))

        api = SimpleNamespace(
            get_quote_list=lambda symbols: [item],
            get_kline_serial=lambda *args, **kwargs: object(),
            is_serial_ready=lambda frame: False,
            get_trading_calendar=lambda *args: SimpleNamespace(to_dict=lambda mode: []),
            wait_update=advance,
            is_changing=lambda value: True,
            close=Mock(),
        )
        api.create_task = lambda coro: (asyncio.run(coro) or SimpleNamespace(done=lambda: True))
        with patch.dict(sys.modules, {'tqsdk': SimpleNamespace(TqApi=lambda **kw: api, TqAuth=lambda *args: None)}), \
             patch.object(tq_provider, 'load_catalog'), patch.object(tq_provider, 'DURATIONS', ()), \
             patch.object(tq_provider, 'in_session', return_value=True), \
             patch.object(tq_provider, 'emit', emit):
            with self.assertRaises(StopIteration):
                tq_provider.run(dict(tqUser='fixture', tqPassword='fixture', symbols=['CFFEX.IM2611'],
                                     historyBars=100, beforeOpenMinutes=5, afterCloseMinutes=10,
                                     clickhouseReadOnly=True))
        api.close.assert_called_once_with()
        self.assertEqual(len(events), len(snapshots))
        return events

    def test_tq_emits_daily_high_and_low_on_initial_quote_and_updates(self):
        quotes = self.collect_tq_quotes([
            {'highest': 8050, 'lowest': 7920},
            {'highest': 8060, 'lowest': 7910},
        ])
        self.assertEqual([(quote['high'], quote['low']) for quote in quotes],
                         [(8050, 7920), (8060, 7910)])
        expected = dict(last=8000, preClose=7950, open=7960, volume=12345,
                        openInterest=54321, bid=7999.8, ask=8000.2)
        self.assertEqual({key: quotes[0][key] for key in expected}, expected)

    def test_tq_missing_or_nonfinite_extrema_remain_null(self):
        quotes = self.collect_tq_quotes([
            {'highest': 8050, 'lowest': 7920},
            {'highest': float('nan'), 'lowest': 7920},
            {'highest': 8050, 'lowest': float('inf')},
            {},
        ])
        self.assertEqual([(quote['high'], quote['low']) for quote in quotes],
                         [(8050, 7920), (None, 7920), (8050, None), (None, None)])

    def test_tq_off_session_startup_skips_archive_and_cleared_option_quotes(self):
        future = Row(datetime='2026-12-08 14:59:59', underlying_symbol='', ins_class='FUTURE',
                     trading_time=SimpleNamespace(day=[], night=[]), last_price=6400,
                     pre_close=6380, open=6390, volume=100, open_interest=1000,
                     bid_price1=float('nan'), ask_price1=float('nan'))
        archive_opt = Row(datetime='2026-12-08 14:59:59', underlying_symbol='', ins_class='OPTION',
                          trading_time=SimpleNamespace(day=[], night=[]), last_price=110,
                          pre_close=108, open=109, volume=50, open_interest=500,
                          bid_price1=109.8, ask_price1=110.2)
        cleared_opt = Row(datetime='2026-12-08 14:59:59', underlying_symbol='', ins_class='OPTION',
                          trading_time=SimpleNamespace(day=[], night=[]), last_price=110,
                          pre_close=108, open=109, volume=50, open_interest=500,
                          bid_price1=float('nan'), ask_price1=float('nan'))
        items = {
            'CFFEX.IM2612': future,
            'CFFEX.MO2612-C-6400': cleared_opt,
            'CFFEX.MO2612-P-6400': archive_opt,
        }
        calls = iter([None])
        events = []

        def emit(kind, **payload):
            if kind == 'data':
                events.extend(payload['quotes'])

        api = SimpleNamespace(
            get_quote_list=lambda symbols: [items[s] for s in symbols],
            get_kline_serial=lambda *args, **kwargs: object(),
            is_serial_ready=lambda frame: False,
            get_trading_calendar=lambda *args: SimpleNamespace(to_dict=lambda mode: []),
            wait_update=lambda **kw: next(calls),
            is_changing=lambda value: True,
            close=Mock(),
        )
        api.create_task = lambda coro: (asyncio.run(coro) or SimpleNamespace(done=lambda: True))
        with patch.dict(sys.modules, {'tqsdk': SimpleNamespace(TqApi=lambda **kw: api, TqAuth=lambda *args: None)}), \
             patch.object(tq_provider, 'load_catalog'), patch.object(tq_provider, 'DURATIONS', ()), \
             patch.object(tq_provider, 'in_session', return_value=False), \
             patch.object(tq_provider, 'emit', emit):
            with self.assertRaises(StopIteration):
                tq_provider.run(dict(
                    tqUser='fixture', tqPassword='fixture',
                    symbols=['CFFEX.IM2612', 'CFFEX.MO2612-C-6400'],
                    products={'CFFEX.MO2612-P-6400': 0},
                    historyBars=100, beforeOpenMinutes=5, afterCloseMinutes=10,
                    clickhouseReadOnly=True,
                ))
        self.assertEqual([q['symbol'] for q in events], ['CFFEX.IM2612'])


if __name__ == '__main__':
    unittest.main()
