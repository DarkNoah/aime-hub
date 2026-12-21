from datetime import datetime
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'sdk'), str(ROOT / 'worker')]
from option_preview import preview
from strategy_monitor import ExchangeCalendar

TIME = int(datetime.fromisoformat('2026-11-20T10:00:00+08:00').timestamp())
SOURCE = 'CFFEX.IM2701'
INDEX = 'SSE.000852'
CALL = 'CFFEX.MO2701-C-5000'
PUT = 'CFFEX.MO2701-P-5100'


def bar(symbol, price, volume=20, time=TIME):
    return dict(symbol=symbol, duration=60, time=time, open=price, high=price, low=price, close=price, volume=volume)


def pick(symbols, bars, spots=None, prefix=(), source=None, quantity=None):
    return preview(dict(source=source or bar(SOURCE, 5200), spots=[bar(INDEX, 5050)] if spots is None else spots,
                        contracts=[dict(symbol=s) if isinstance(s, str) else s for s in symbols],
                        bars=bars, prefix=prefix, executionQuantity=quantity, participationRate=.1, mode='time_value_third'),
                   ExchangeCalendar({'2026-11-20': True}))


class OptionPreviewTest(unittest.TestCase):
    def test_prefer_original_eligible_candidate_and_fallback_independently_by_side(self):
        other = CALL.replace('5000', '5025')
        result = pick([CALL, other, PUT], [bar(CALL, 75, 3), bar(other, 75), bar(PUT, 75, 1)])
        self.assertEqual(result, dict(call=other, put=PUT, fallback={'put': dict(basis='low_volume', asOf=TIME+60)}))

    def test_execution_uses_sdk_eligibility_for_requested_lots_without_indicative_fallbacks(self):
        bars = [bar(CALL, 75, 20), bar(PUT, 75, 1)]
        thin = {'INSUFFICIENT_VOLUME': 1}
        self.assertEqual(pick([CALL, PUT], bars, quantity=2),
                         dict(call=CALL, put=None, rejections=dict(put=thin)))
        self.assertEqual(pick([CALL, PUT], bars, quantity=3),
                         dict(call=None, put=None, rejections=dict(call=thin, put=thin)))
        missing = pick([CALL], bars, spots=[bar(INDEX, 5050, time=TIME-60)], quantity=1)
        self.assertEqual(missing['rejections']['call'], {'UNDERLYING_MINUTE_MISSING': 1})
        self.assertEqual(pick([CALL], [bar(CALL, 10)], quantity=1)['rejections']['call'], {'BELOW_INTRINSIC': 1})

    def test_execution_reports_each_rejected_contract_once_on_the_requested_side(self):
        symbols = [CALL.replace('5000', str(strike)) for strike in range(5000, 5006)]
        bars = [bar(symbols[0], 75, 0), bar(symbols[1], 75, 9), bar(symbols[2], 0),
                bar(symbols[3], 2), bar(symbols[4], 75, time=TIME-60), bar(PUT, 75)]
        result = pick([*symbols, PUT], bars, quantity=1)
        self.assertEqual(result, dict(call=None, put=PUT, rejections={'call': {
            'NO_TRADES': 1, 'INSUFFICIENT_VOLUME': 1, 'INVALID_PREMIUM': 1,
            'BELOW_INTRINSIC': 1, 'OPTION_MINUTE_MISSING': 2,
        }}))
        self.assertEqual(pick([CALL], [bar(CALL, 75)], quantity=1)['rejections'], {'put': {}})

    def test_execution_can_use_only_the_previous_complete_pair_and_keeps_volume_filters(self):
        old = bar(CALL, 75, 20, TIME-60)
        spots = [bar(INDEX, 5050, time=TIME-60), bar(INDEX, 5100)]
        def select(bars, quantity=1):
            return pick([CALL, PUT], bars, spots, quantity=quantity)
        choice = select([old, bar(PUT, 25)], 2)
        self.assertEqual((choice['call'], choice['put']), (CALL, PUT))
        self.assertEqual(choice['fallback'], {'call': dict(basis='recent', asOf=TIME)})
        self.assertIsNone(select([old], 3)['call'])
        self.assertIsNone(select([bar(CALL, 75, time=TIME-120)])['call'])
        for current in (bar(CALL, 99), bar(CALL, 150, 0), bar(CALL, 150, 9)):
            self.assertIsNone(select([old, current])['call'])
        self.assertNotIn('fallback', select([old, bar(CALL, 150), bar(PUT, 25)]))

    def test_low_volume_ranks_by_ratio_then_cumulative_volume_including_unpaired_minutes(self):
        other = CALL.replace('5000', '4950')
        symbols = [CALL, other]
        # Equal ratios: for both candidates the intrinsic value is two thirds of the premium.
        bars = [bar(CALL, 75, 1), bar(other, 150, 1), bar(other, 160, 300, TIME-60)]
        prefix = [dict(symbol=CALL, stamp=TIME-600, lots=800), dict(symbol=other, stamp=TIME-600, lots=690)]
        for order in (symbols, symbols[::-1]):
            self.assertEqual(pick(order, bars, prefix=prefix)['call'], other)
        bars[1] = bar(other, 175, 1)
        self.assertEqual(pick(symbols, bars, prefix=prefix)['call'], CALL)

    def test_recent_price_pairs_outrank_inconsistent_or_unmatched_quotes(self):
        other = CALL.replace('5000', '5025')
        bars = [bar(other, 10), bar(CALL, 75, time=TIME-60), bar(other, 75, time=TIME-120),
                bar(other, 75, time=TIME+60)]
        result = pick([other, CALL], bars, spots=[bar(INDEX, 5050), bar(INDEX, 5050, time=TIME-60)])
        self.assertEqual(result, dict(call=CALL, put=None, fallback={'call': dict(basis='recent', asOf=TIME)}))
        only_bad = pick([CALL, other], [bar(CALL, 10), bar(other, 24)])
        self.assertEqual(only_bad['call'], other)
        self.assertEqual(only_bad['fallback']['call']['basis'], 'below_intrinsic')

    def test_no_recent_premiums_choose_nearest_previously_traded_strike_per_side_with_stable_ties(self):
        call_above = CALL.replace('5000', '5100')
        put_below = PUT.replace('5100', '5000')
        invalid = [dict(symbol=CALL.replace('5000', '5051'), expired=True),
                   dict(symbol=CALL.replace('5000', '5052'), expiryDay='2026-11-19')]
        for symbols in ([call_above, put_below, CALL, PUT], [PUT, CALL, put_below, call_above]):
            prefix = [dict(symbol=s, stamp=TIME-600, lots=5) for s in [*symbols, *(m['symbol'] for m in invalid)]]
            result = pick([*symbols, *invalid], [], prefix=prefix)
            self.assertEqual((result['call'], result['put']), (CALL, PUT))
            self.assertEqual(result['fallback'], {key: dict(basis='nearest_strike', asOf=TIME+60) for key in ('call', 'put')})
        self.assertEqual(pick(invalid, []), dict(call=None, put=None))

    def test_missing_index_prices_use_futures_for_strike_only(self):
        near_future = CALL.replace('5000', '5200')
        result = pick([CALL, near_future], [bar(CALL, 300), bar(near_future, 20)], spots=[])
        self.assertEqual(result, dict(call=near_future, put=None,
                                     fallback={'call': dict(basis='futures_strike', asOf=TIME+60)}))

    def test_zero_trade_minutes_do_not_supply_prices_and_untraded_contracts_cannot_win(self):
        closer = CALL.replace('5000', '5050')
        zero = bar(closer, 75, 0)
        bars = [zero, bar(CALL, 75, 1, TIME-60)]
        spots = [bar(INDEX, 5050, time=TIME-60), bar(INDEX, 5050)]
        result = pick([CALL, closer, PUT], bars, spots=spots)
        self.assertEqual(result, dict(call=CALL, put=None, waitingForTrade=['put'],
                                     fallback={'call': dict(basis='low_volume', asOf=TIME)}))
        # The closer strike only traded yesterday. Only today's earlier trade can qualify for the strike fallback.
        prefix = [dict(symbol=closer, stamp=TIME-86400, lots=999), dict(symbol=CALL, stamp=TIME-600, lots=1)]
        self.assertEqual(pick([CALL, closer], [zero], prefix=prefix)['call'], CALL)
        self.assertEqual(pick([closer], [zero]), dict(call=None, put=None, waitingForTrade=['call']))

    def test_legacy_commodity_catalog_can_rank_by_code_without_a_multiplier(self):
        symbol = 'SHFE.au2612C700'
        future = bar('SHFE.au2612', 710)
        result = pick([symbol], [bar(symbol, 15)], spots=[future], source=future)
        self.assertEqual(result, dict(call=symbol, put=None))
