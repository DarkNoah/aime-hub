import asyncio
from collections import Counter
import pandas as pd
from unittest.mock import Mock
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
from tq_subscriptions import TqSubscriptions
import tq_provider


class SharedSubscriptionsTest(unittest.TestCase):
    def test_archive_paper_smart_selection_and_chart_share_sdk_handles(self):
        quotes, charts = Counter(), Counter()
        def get_quotes(symbols):
            quotes.update(symbols)
            return [object() for _ in symbols]
        def get_chart(symbol, duration, data_length):
            charts[symbol, duration, data_length] += 1
            return object()
        def schedule(coro):
            asyncio.run(coro)
            return SimpleNamespace(done=lambda: True)

        api = SimpleNamespace(get_quote_list=get_quotes, get_kline_serial=get_chart, create_task=schedule)
        live = TqSubscriptions(api, 100, (60, 300))
        future, option, spot = 'CFFEX.IM2612', 'CFFEX.MO2612-C-7000', 'SSE.000852'
        def apply(full=(), paper=(), auto=None, references=()):
            live.configure(dict(symbols=full, paper=paper, products=auto or {}, references=references))
            while live.pending:
                live.register_next()

        with patch('tq_subscriptions.time.time', return_value=3720):
            apply(auto={future: 3600, option: 0})
            apply(paper=[option], auto={future: 3600, option: 0}, references=[future, spot])
            apply(full=[future], paper=[option], auto={future: 3660, option: 0}, references=[future, spot])
            live.minute(future)  # Main contract mapped to the same dated contract.
            apply()
            apply(full=[future], auto={option: 0})
        self.assertEqual(quotes, {future: 1, option: 1, spot: 1})
        self.assertEqual(charts, {(future, 60, 4): 1, (option, 60, 100): 1,
                                  (spot, 60, 100): 1, (future, 300, 100): 1})
        self.assertEqual(live.symbols, {future, option})

    def test_product_stream_emits_source_quote_and_checkpoints_only_closed_minutes(self):
        class Row(dict):
            __getattr__ = dict.__getitem__
        symbol = 'CFFEX.IM2612'
        api = Mock()
        item = Row(datetime='2026-12-04 10:00:00', ins_class='FUTURE', underlying_symbol='',
                   last_price=7100, trading_time=SimpleNamespace(day=[], night=[]))
        frame = pd.DataFrame([dict(datetime=t * 1_000_000_000, id=i, open=1, high=2,
                                   low=1, close=2, volume=5, close_oi=100+i) for i, t in enumerate([3600, 3660, 3720])])
        api.create_task.side_effect = lambda coro: (asyncio.run(coro) or SimpleNamespace(done=lambda: True))
        api.get_quote_list.return_value = [item]
        api.get_kline_serial.return_value = frame
        api.wait_update.side_effect = [True, StopIteration]
        api.is_serial_ready.return_value = api.is_changing.return_value = True
        api.get_trading_calendar.return_value.to_dict.return_value = []
        events = []
        with patch.dict(sys.modules, {'tqsdk': SimpleNamespace(TqApi=lambda **_: api, TqAuth=lambda *_: None)}), \
             patch.object(tq_provider, 'load_catalog') as catalog, \
             patch.object(tq_provider.time, 'time', return_value=3722), \
             patch.object(tq_provider, 'in_session', return_value=True), \
             patch.object(tq_provider, 'emit', lambda kind, **payload: events.append((kind, payload))):
            with self.assertRaises(StopIteration):
                tq_provider.run(dict(tqUser='fixture', tqPassword='fixture', loadCatalog=False, symbols=[],
                                     paper=[symbol], products={symbol: 3600}, historyBars=100,
                                     beforeOpenMinutes=0, afterCloseMinutes=0))
        catalog.assert_not_called()
        api.get_quote_list.assert_called_once_with([symbol])
        api.get_kline_serial.assert_called_once_with(symbol, 60, data_length=5)
        api.get_tick_serial.assert_not_called()
        data = [row for kind, row in events if kind == 'data']
        self.assertEqual([q['last'] for row in data for q in row['quotes']], [7100])
        self.assertEqual([b['time'] for row in data for b in row['bars']], [3660])
        self.assertEqual([b['openInterest'] for row in data for b in row['bars']], [101])
        self.assertEqual([p['latest'] for row in data for p in row.get('progress', [])], [{'60':3660}])


if __name__ == '__main__':
    unittest.main()
