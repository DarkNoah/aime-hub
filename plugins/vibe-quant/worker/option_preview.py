"""Read-only market preview using the same selection rule and volume accounting as the SDK."""
from dataclasses import replace
import json
import sys

if __name__ == '__main__':
    sys.path.insert(0, sys.argv[1])

from quant_sdk import Bar, Fees
from quant_sdk.hub import trading_day_volumes
from quant_sdk.options import catalog_option, choose_option
from strategy_monitor import ExchangeCalendar


def preview(snapshot, calendar):
    source = snapshot['source']
    stamp = source['time']
    day = calendar.trading_day(stamp, futures=not source['symbol'].startswith(('SSE.', 'SZSE.', 'BSE.')))
    prefix = trading_day_volumes(snapshot['prefix'], calendar)
    minutes = {}
    for row in [*snapshot['bars'], source, snapshot['spot']]:
        if row['time'] == stamp and row['duration'] == 60:
            bar = Bar(**row, end_time=stamp + 60, trading_day=day)
            minutes[bar.symbol] = replace(bar, day_volume=prefix[bar.symbol, day] + bar.volume)
    fees = Fees()
    chain = [item for meta in snapshot['contracts']
             if (item := catalog_option(meta, source['symbol'], fees, calendar))]
    picks = {}
    for right, key in [('C', 'call'), ('P', 'put')]:
        choice, _ = choose_option(chain, right, minutes[source['symbol']], minutes.get,
                                  snapshot['participationRate'], snapshot['mode'])
        picks[key] = choice['symbol'] if choice else None
    return picks


if __name__ == '__main__':
    print(json.dumps(preview(json.load(sys.stdin), ExchangeCalendar())))
