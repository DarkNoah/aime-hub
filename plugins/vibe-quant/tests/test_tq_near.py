import asyncio
from datetime import datetime
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker'))
from common import TZ
from tq_near import NearMonths, front_months, resolve_month
from tq_subscriptions import TqSubscriptions
import tq_provider


def stamp(text):
    return int(datetime.fromisoformat(text).replace(tzinfo=TZ).timestamp())


def future(symbol, date, expired=False):
    return dict(instrument_id=symbol, instrument_name='中证1000' + symbol[-4:],
                ins_class='FUTURE', price_tick=0.2, volume_multiple=200,
                delivery_year=int(date[:4]), delivery_month=int(date[5:7]),
                expired=expired, expire_datetime=stamp(date + ' 15:00:00'))


alias = 'NEAR@CFFEX.IM'
main = 'KQ.m@CFFEX.IM'
dec = future('CFFEX.IM2612', '2026-12-18', True)
jan = future('CFFEX.IM2701', '2027-01-15')
mar = future('CFFEX.IM2703', '2027-03-19')
now = stamp('2026-12-21 10:00:00')


def provider(rows):
    by_code = {row['instrument_id']: row for row in rows}
    api = Mock()
    api.query_quotes = AsyncMock(return_value=list(by_code))
    api.query_symbol_info = AsyncMock(side_effect=lambda codes: pd.DataFrame([by_code[s] for s in codes]))
    api.create_task.side_effect = lambda coro: (asyncio.run(coro) or SimpleNamespace(done=lambda: True))
    return api


class NearMonthsTest(unittest.TestCase):
    def test_catalog_uses_all_batches_and_keeps_main_separate(self):
        rows = [mar, dict(instrument_id=main, instrument_name='中证1000主连',
                          ins_class='CONT', underlying_symbol='CFFEX.IM2703')]
        rows.extend(dict(instrument_id=f'SSE.{i:06}', instrument_name='stock', ins_class='STOCK')
                    for i in range(298))
        rows.extend([jan, dict(jan, instrument_id='CFFEX.IM2701-C-6000', ins_class='OPTION')])
        with patch.object(tq_provider, 'emit') as emit, patch.object(tq_provider.time, 'time', return_value=now):
            asyncio.run(tq_provider.load_catalog(provider(rows)))
        records = [r for call in emit.call_args_list for r in call.kwargs.get('instruments', [])]
        self.assertEqual([r for r in records if r['symbol'].startswith('NEAR@')], [
            dict(symbol=alias, name='中证1000近月连续', exchange='CFFEX', product='IM',
                 priceTick=0.2, kind='continuous', underlying='CFFEX.IM2701', volumeMultiple=200, expired=False)])
        self.assertEqual(next(r['underlying'] for r in records if r['symbol'] == main), 'CFFEX.IM2703')

    def test_delivery_order_skips_stale_expired_and_unknown_contracts(self):
        contracts = [dict(dec, expired=False), mar, jan, dict(jan, instrument_id='CFFEX.IC2701', expired=True),
                     dict(jan, instrument_id='CFFEX.IF2701', expire_datetime=float('nan')),
                     future('CZCE.SR001', '2030-01-15'), future('CZCE.SR909', '2029-09-15')]
        fronts = front_months(contracts, now)
        self.assertEqual({s: row['instrument_id'] for s, row in fronts.items()},
                         {alias: 'CFFEX.IM2701', 'NEAR@CZCE.SR': 'CZCE.SR909'})

    def test_expiration_keeps_final_day_and_switches_before_night(self):
        api = provider([mar, jan, dec])
        months = NearMonths(api)
        plan = dict(symbols=[alias])
        front = months.update(plan, stamp('2027-01-15 14:59:59'))[alias]
        self.assertEqual(front.actual, jan['instrument_id'])
        self.assertTrue(front.contains(stamp('2027-01-15 15:00:00')))
        months.update(plan, stamp('2027-01-15 16:00:00'))
        self.assertEqual(api.query_quotes.await_count, 1)
        following = months.update(plan, stamp('2027-01-15 18:00:00'))[alias]
        self.assertEqual(following.actual, mar['instrument_id'])
        self.assertFalse(following.contains(stamp('2027-01-15 15:00:00')))
        self.assertTrue(following.contains(stamp('2027-01-15 21:00:00')))
        self.assertEqual(api.query_quotes.await_count, 2)

    def test_no_boundary_prevents_backfilling_prior_trading_days(self):
        month = asyncio.run(resolve_month(provider([mar, jan]), alias, now))
        self.assertFalse(month.contains(stamp('2026-12-18 15:00:00')))
        self.assertTrue(month.contains(stamp('2026-12-21 09:30:00')))

    def test_async_lookup_replays_an_existing_subscription_once_and_honors_removal(self):
        api = provider([jan, dec])
        pending = []
        api.create_task.side_effect = pending.append
        months = NearMonths(api)
        live = TqSubscriptions(api, 50, (60,))
        actual = jan['instrument_id']
        plan = dict(symbols=[actual, alias])
        self.assertEqual(live.configure(plan, months.update(plan, now)), {actual})
        self.assertEqual(live.configure(plan, months.update(plan, now)), set())
        self.assertEqual(len(pending), 1)
        asyncio.run(pending.pop())
        self.assertTrue(months.changed)
        self.assertEqual(live.configure(plan, months.update(plan, now)), {actual})
        self.assertEqual(live.configure(plan, months.update(plan, now)), set())
        self.assertFalse(months.changed)
        removed = dict(symbols=[actual])
        live.configure(removed, months.update(removed, now))
        self.assertFalse(live.near)
        self.assertEqual(live.symbols, {actual})

    def test_pending_lookup_and_failure_never_forward_local_code_to_tq(self):
        api = provider([jan, dec])
        api.query_quotes.side_effect = [ValueError('fixture'), [r['instrument_id'] for r in [jan, dec]]]
        plan = dict(symbols=[alias, main])
        months = NearMonths(api)
        live = TqSubscriptions(api, 50, (60,))
        with patch('tq_near.emit') as emit:
            live.configure(plan, months.update(plan, now))
            self.assertEqual(live.symbols, {main})
            emit.assert_called_once()
            self.assertEqual(months.update(plan, now + 50), {})
        live.configure(plan, months.update(plan, now + 60))
        self.assertEqual(live.symbols, {main, jan['instrument_id']})
        live.configure(dict(symbols=[main]))
        self.assertFalse(live.near)
        self.assertEqual(live.symbols, {main})

    def test_collector_shares_real_handles_and_limits_alias_history_after_roll(self):
        class Row(dict):
            __getattr__ = dict.__getitem__
        actual = jan['instrument_id']
        api = provider([mar, jan, dec])
        quote = Row(datetime='2026-12-21 10:00:00', ins_class='FUTURE', underlying_symbol='',
                    last_price=7100, trading_time=SimpleNamespace(day=[], night=[]))
        quotes = {actual: quote, main: Row(quote, ins_class='CONT', underlying_symbol=mar['instrument_id'],
                                          last_price=7000)}
        api.get_quote_list.side_effect = lambda symbols: [quotes[s] for s in symbols]
        before = stamp('2026-12-18 14:59:00')
        def bars(symbol, duration, data_length):
            price = 7100 if symbol == actual else 7000
            return pd.DataFrame([dict(datetime=t * 1_000_000_000, id=i, open=price, high=price,
                                      low=price, close=price, volume=5) for i, t in enumerate([before, now])])
        api.get_kline_serial.side_effect = bars
        api.wait_update.side_effect = [True, StopIteration]
        api.is_serial_ready.return_value = api.is_changing.return_value = True
        api.get_trading_calendar.return_value.to_dict.return_value = []
        events = []
        with patch.dict(sys.modules, {'tqsdk': SimpleNamespace(TqApi=lambda **_: api, TqAuth=lambda *_: None)}), \
             patch.object(tq_provider.time, 'time', return_value=now), \
             patch.object(tq_provider, 'in_session', return_value=True), \
             patch.object(tq_provider, 'DURATIONS', (60, 300)), \
             patch.object(tq_provider, 'TickCollector') as collector, \
             patch.object(tq_provider, 'emit', lambda kind, **payload: events.append((kind, payload))):
            collector.return_value.frames = {}
            with self.assertRaises(StopIteration):
                tq_provider.run(dict(tqUser='fixture', tqPassword='fixture', loadCatalog=False,
                                     symbols=[alias, actual, main], products={actual: 0}, historyBars=100,
                                     beforeOpenMinutes=0, afterCloseMinutes=0))
        api.query_quotes.assert_awaited_once_with(ins_class='FUTURE', exchange_id='CFFEX', product_id='IM')
        api.get_quote_list.assert_called_once_with(sorted([actual, main]))
        self.assertEqual([x.args for x in api.get_kline_serial.call_args_list].count((actual, 60)), 1)
        self.assertEqual({x.args[0] for x in collector.return_value.subscribe.call_args_list},
                         {actual, mar['instrument_id']})
        def data(key):
            return [value for kind, payload in events if kind == 'data' for value in payload.get(key, [])]
        source = {q['symbol']: (q['last'], q['underlying']) for q in data('quotes')}
        self.assertEqual(source, {main: (7000, mar['instrument_id']), actual: (7100, ''), alias: (7100, actual)})
        self.assertEqual([b['underlying'] for b in data('orderBooks') if b['symbol'] == alias], [actual])
        self.assertEqual([(b['duration'], b['time']) for b in data('bars') if b['symbol'] == alias],
                         [(60, now), (300, now)])
        self.assertEqual([b['time'] for b in data('bars') if b['symbol'] == actual and b['duration'] == 60],
                         [before, now])
        self.assertEqual([p['symbol'] for p in data('progress')], [actual])


if __name__ == '__main__':
    unittest.main()
