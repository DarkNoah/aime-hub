"""Rank synchronized options for display or execution using the local, closed-minute snapshot."""
from collections import Counter, defaultdict
import json
import re
import sys

if __name__ == '__main__':
    sys.path.insert(0, sys.argv[1])

from quant_sdk import Bar
from quant_sdk.hub import trading_day_volumes
from quant_sdk.options import choose_live_option, choose_option, option_terms
from strategy_monitor import ExchangeCalendar


def preview_terms(meta, source, calendar):
    # Older commodity catalogs can carry the right and strike only in the exchange code.
    if not meta.get('optionRight') or not meta.get('strike'):
        code = re.fullmatch(r'[A-Z]+\.[a-zA-Z]+\d{3,4}-?([CP])-?(\d+(?:\.\d+)?)', meta['symbol'])
        if code:
            meta = dict(meta, optionRight=meta.get('optionRight') or code[1], strike=meta.get('strike') or float(code[2]))
    return option_terms(meta, source, calendar)


def pick_side(chain, right, series, source, participation_rate, mode):
    if not chain:
        return None, None
    # A recent, internally consistent pair is more useful than a premium below intrinsic.
    inconsistent = None
    for spot, quotes in series:
        choice, _ = choose_option(chain, right, spot, quotes.get, participation_rate, mode, indicative=True)
        if not choice:
            continue
        basis = choice.get('basis')
        if basis == 'below_intrinsic':
            if inconsistent is None:
                inconsistent = choice['symbol'], dict(basis=basis, asOf=spot.end_time)
            continue
        if not basis and spot.time < source['time']:
            basis = 'recent'
        return choice['symbol'], dict(basis=basis, asOf=spot.end_time) if basis else None
    if inconsistent:
        return inconsistent

    # Without a paired premium the time-value ratio is unknown. Prefer the
    # nearest strike, then the in-the-money side of an equidistant pair.
    if series:
        reference = series[0][0]
        price, stamp, basis = reference.close, reference.end_time, 'nearest_strike'
    else:
        price, stamp, basis = source['close'], source['time'] + 60, 'futures_strike'

    def strike_rank(item):
        intrinsic = (price - item.strike) * (1 if right == 'C' else -1)
        return round(abs(intrinsic), 12), intrinsic < 0, item.expiry_day or '9999', item.symbol

    item = min(chain, key=strike_rank)
    return item.symbol, dict(basis=basis, asOf=stamp)


def minute_bar(row, trading_day, day_volume=None):
    return Bar(row['symbol'], row['time'], row['time'] + 60, trading_day, 60,
               row['open'], row['high'], row['low'], row['close'], row['volume'],
               day_volume=day_volume)


def preview(snapshot, calendar):
    source = snapshot['source']
    quantity = snapshot.get('executionQuantity')
    futures = not source['symbol'].startswith(('SSE.', 'SZSE.', 'BSE.'))
    day = calendar.trading_day(snapshot.get('executionEnd', source['time'] + 60) - 60, futures=futures)
    totals = trading_day_volumes(snapshot['prefix'], calendar)
    minutes = defaultdict(dict)
    for row in sorted(snapshot['bars'], key=lambda row: row['time']):
        stamp = row['time']
        if stamp > source['time'] or row['duration'] != 60:
            continue
        # Keep zero-volume execution bars so the SDK can distinguish them from missing data.
        if row['volume'] <= 0 and not (quantity and stamp >= source['time'] - 60):
            continue
        bar_day = calendar.trading_day(stamp, futures=True)
        key = row['symbol'], bar_day
        totals[key] += max(0, row['volume'])
        minutes[stamp][row['symbol']] = minute_bar(row, bar_day, totals[key])

    series = []
    for row in sorted(snapshot['spots'], key=lambda row: row['time'], reverse=True):
        stamp = row['time']
        if stamp <= source['time'] and row['close'] > 0 and calendar.trading_day(stamp, futures=futures) == day:
            spot = minute_bar(row, day)
            series.append((spot, minutes[stamp]))

    sides = defaultdict(list)
    for meta in snapshot['contracts']:
        item = preview_terms(meta, source['symbol'], calendar)
        if item and not meta.get('expired') and (not item.expiry_day or item.expiry_day >= day):
            sides[item.option_right].append(item)
    if quantity:
        # Reuse the monitor's strict two-minute policy, never the chart's indicative alternatives.
        for spot, quotes in series:
            quotes[spot.symbol] = spot

        def minute_at(symbol, end):
            return minutes[end - 60].get(symbol)

        picks = dict(call=None, put=None)
        for right, key in [('C', 'call'), ('P', 'put')]:
            if not sides[right]:
                picks.setdefault('rejections', {})[key] = {}
                continue
            reasons = Counter()
            end = snapshot.get('executionEnd', source['time'] + 60)
            choice, _ = choose_live_option(sides[right], right, sides[right][0].option_underlying, end, day,
                                           minute_at, snapshot['participationRate'], snapshot['mode'],
                                           quantity=quantity, rejections=reasons)
            if choice:
                picks[key] = choice['symbol']
                if choice['selection_end'] != end:
                    picks.setdefault('fallback', {})[key] = dict(basis='recent', asOf=choice['selection_end'])
            else:
                picks.setdefault('rejections', {})[key] = reasons
        return picks
    picks, fallback, waiting = {}, {}, []
    for right, key in [('C', 'call'), ('P', 'put')]:
        traded = [item for item in sides[right] if totals[item.symbol, day] > 0]
        picks[key], reason = pick_side(traded, right, series, source, snapshot['participationRate'], snapshot['mode'])
        if reason:
            fallback[key] = reason
        if sides[right] and not traded:
            waiting.append(key)
    if fallback:
        picks['fallback'] = fallback
    if waiting:
        picks['waitingForTrade'] = waiting
    return picks


if __name__ == '__main__':
    print(json.dumps(preview(json.load(sys.stdin), ExchangeCalendar())))
