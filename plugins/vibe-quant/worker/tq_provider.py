import json
import re
import sys
import threading
import time
from collections import deque
from datetime import datetime, timedelta
from common import number, TZ, DURATIONS, bar, emit, in_session, instrument, quote, timestamp
from order_book import tq_book
from ticks import TickCollector, tick_targets
from tq_near import NearMonths, front_months, near_instrument
from tq_subscriptions import TqSubscriptions

KINDS = {'STOCK': 'stock', 'FUND': 'stock', 'INDEX': 'stock', 'FUTURE': 'future', 'OPTION': 'option', 'CONT': 'continuous'}


async def load_catalog(api):
    symbols = await api.query_quotes(ins_class=list(KINDS), expired=False)
    if not symbols:
        raise ValueError('Empty TqSdk catalog')
    futures = []
    for offset in range(0, len(symbols), 300):
        records = []
        batch = symbols[offset:offset + 300]
        frame = await api.query_symbol_info(batch)
        rows = frame.to_dict('records')
        if {row['instrument_id'] for row in rows} != set(batch):
            raise ValueError('Incomplete TqSdk catalog batch')
        for row in rows:
            symbol = row['instrument_id']
            kind = KINDS.get(row['ins_class'])
            if not kind:
                continue
            if row['ins_class'] == 'INDEX' and not symbol.startswith(('SSE.', 'SZSE.')):
                # Commodity weighted indices are not exchange stock indices.
                kind = 'continuous'
            record = instrument(symbol, row['instrument_name'], kind, row.get('product_id', ''),
                                row.get('price_tick'), row.get('underlying_symbol', ''), row.get('expired', False))
            if kind == 'stock':
                record['assetClass'] = row['ins_class'].lower()
            if kind == 'future':
                futures.append(row)
            if kind in ('future', 'option'):
                multiple = number(row.get('volume_multiple'))
                if multiple is not None and multiple > 0:
                    record['volumeMultiple'] = multiple
            if kind == 'option':
                right = {'CALL': 'C', 'PUT': 'P'}.get(row.get('option_class'))
                expiry = number(row.get('expire_datetime'))
                fields = dict(optionRight=right, strike=number(row.get('strike_price')),
                              expiryDay=datetime.fromtimestamp(expiry, TZ).date().isoformat() if expiry and expiry > 0 else None)
                record.update({key: value for key, value in fields.items() if value is not None})
            records.append(record)
        emit('catalog', instruments=records)
    fronts = front_months(futures, time.time())
    if fronts:
        emit('catalog', instruments=[near_instrument(s, row) for s, row in fronts.items()])
    emit('catalog_complete')


def read_plans(updates):
    for line in sys.stdin:
        updates.append(json.loads(line))


def publish_bars(live, initialized, closed, active, mapped, boundary, minute_changed):
    changed_bars, progress = [], []
    for key, frame in live.serials.items():
        symbol, duration = key
        archive = duration == 60 and symbol in live.products
        public_series = symbol in live.full or (duration == 60 and (symbol in live.references or symbol in mapped))
        if not (archive or public_series) or not live.api.is_serial_ready(frame):
            continue
        month = live.near.get(symbol)
        if month and month.symbol not in live.near_full and not (
                duration == 60 and month.symbol in live.near_references):
            month = None
        first = key not in initialized
        changed = live.api.is_changing(frame)
        if not first and not changed and not (archive and minute_changed):
            continue
        if not first and not archive and symbol not in active and symbol not in mapped and symbol not in live.references:
            continue
        previous = closed.get(symbol, 0)
        rows = frame if first else frame.tail(2)
        if archive and not first and len(rows) and rows['datetime'].iloc[0] / 1e9 > previous + 60:
            # Updates can contain more than one new closed minute.
            rows = frame[frame['datetime'] >= previous * 1_000_000_000]
        first_closed = last_closed = 0
        for row in rows.to_dict('records'):
            stamp = row.get('datetime')
            if row.get('id', 0) < 0 or not number(stamp):
                continue
            start = int(stamp) // 1_000_000_000
            complete = archive and previous < start < boundary
            if not complete and not (public_series and (changed or first)):
                continue
            value = bar(symbol, duration, start, row)
            if value:
                changed_bars.append(value)
                if month and month.contains(start):
                    changed_bars.append(dict(value, symbol=month.symbol))
                if complete:
                    first_closed = first_closed or start
                    last_closed = start
                if len(changed_bars) >= 2000:
                    emit('data', quotes=[], bars=changed_bars)
                    changed_bars = []
        if last_closed:
            closed[symbol] = last_closed
            progress.append(dict(symbol=symbol, latest={'60': last_closed}, firstBarAt=first_closed,
                                 lastBarAt=last_closed, outcome='ready'))
        elif archive and first and not previous:
            progress.append(dict(symbol=symbol, latest={}, firstBarAt=0, lastBarAt=0, outcome='empty'))
        initialized.add(key)
    if changed_bars or progress:
        emit('data', quotes=[], bars=changed_bars, progress=progress)


def run(config):
    from tqsdk import TqApi, TqAuth
    api = TqApi(auth=TqAuth(config['tqUser'], config['tqPassword']))
    try:
        if config.get('loadCatalog', True):
            api.create_task(load_catalog(api))
        updates = deque(maxlen=1)
        if config.get('liveControl'):
            threading.Thread(target=read_plans, args=(updates,), daemon=True).start()
        live = TqSubscriptions(api, config['historyBars'], DURATIONS)
        near = NearMonths(api)
        plan = config
        live.configure(plan, near.update(plan, time.time()))
        ticks = None if config.get('clickhouseReadOnly', False) else TickCollector(api, config.get('historyTicks', 10000))
        initialized = set()
        closed = dict(live.products)
        minute_boundary = 0
        calendar = {}
        calendar_day = None
        last_status = 0
        denied = set()
        idle_since = None
        while True:
            if updates or near.changed or time.time() >= near.next_check:
                if updates:
                    plan = updates.pop()
                resumed = live.configure(plan, near.update(plan, time.time()))
                # Replay cached SDK handles when a previously idle reader resumes.
                initialized = {key for key in initialized if key[0] not in resumed}
                closed = {s: max(closed.get(s, 0), stamp) for s, stamp in live.products.items()}
                # The pinned SDK releases chart/quote handles at session close.
                # Keep small inactive sets warm across tab switches, but free a
                # removed large chain without retaining its frames all day.
                if len(live.quotes.keys() - live.symbols) > max(64, len(live.symbols)):
                    raise SystemExit(75)
            if not live.symbols and live.quotes:
                if idle_since is None:
                    idle_since = time.monotonic()
                elif time.monotonic() - idle_since > 120:
                    raise SystemExit(75)
            else:
                idle_since = None
            live.register_next()
            now = datetime.now(TZ)
            if calendar_day != now.date():
                frame = api.get_trading_calendar(now.date() - timedelta(days=10), now.date() + timedelta(days=15))
                calendar = {str(row['date'].date()): bool(row['trading']) for row in frame.to_dict('records')}
                calendar_day = now.date()
            try:
                api.wait_update(deadline=time.time() + 1)
            except Exception as error:
                # TqSdk reports per-instrument grant failures on the shared event loop.
                match = re.search(r'不支持查看 (\S+) 的行情数据', str(error))
                if not match:
                    raise
                symbol = match.group(1)
                if symbol in live.products and symbol not in denied:
                    emit('data', quotes=[], bars=[], progress=[dict(symbol=symbol, latest={},
                         firstBarAt=0, lastBarAt=0, outcome='error')])
                denied.add(symbol)
                continue
            received_at = time.time()
            boundary = int(received_at // 60) * 60
            status_due = time.monotonic() - last_status > 2
            changed_quotes, books = [], []
            active = set()
            full_quotes = {}
            mapped = set()
            for symbol in live.symbols:
                item = live.quotes.get(symbol)
                if item is None:
                    continue
                if symbol in live.full:
                    full_quotes[symbol] = item
                if (symbol in live.full or symbol in live.references) and item.ins_class == 'CONT' and item.underlying_symbol:
                    mapped.add(item.underlying_symbol)
                first = (symbol, 'quote') not in initialized
                changed = api.is_changing(item)
                if symbol not in live.full and not changed and not first and not status_due:
                    continue
                sessions = {'day': item.trading_time.day, 'night': item.trading_time.night}
                if in_session(now, sessions, calendar, config['beforeOpenMinutes'], config['afterCloseMinutes']):
                    active.add(symbol)
                if (first or changed) and (first or symbol in active):
                    source_time = timestamp(item.get('datetime'))
                    value = quote(symbol, source_time, item, {
                        'last': 'last_price', 'preClose': 'pre_close', 'openInterest': 'open_interest',
                        'high': 'highest', 'low': 'lowest',
                        'bid': 'bid_price1', 'ask': 'ask_price1'}, item.underlying_symbol)
                    if symbol not in active:
                        # Avoid overwriting archived intraday option quotes on
                        # off-session restarts (e.g. midnight worker rollover)
                        # when exchange settlement clears bid/ask or updates OI.
                        if symbol not in live.full or (
                            item.ins_class == 'OPTION' and (value is None or value['bid'] is None or value['ask'] is None)
                        ):
                            initialized.add((symbol, 'quote'))
                            continue
                    month = live.near.get(symbol)
                    if month and not month.contains(source_time):
                        month = None
                    if source_time is not None and item.ins_class != 'INDEX' and symbol in live.full:
                        books.append(tq_book(symbol, item, source_time, received_at))
                        if month and month.symbol in live.near_full:
                            books.append(dict(books[-1], symbol=month.symbol, underlying=symbol))
                        initialized.add((symbol, 'quote'))
                    if value:
                        changed_quotes.append(value)
                        if month:
                            changed_quotes.append(dict(value, symbol=month.symbol, underlying=symbol))
                        initialized.add((symbol, 'quote'))
            if changed_quotes or books:
                emit('data', quotes=changed_quotes, bars=[], orderBooks=books)
            targets = tick_targets(full_quotes.keys(), full_quotes.values())
            live.register_actuals(mapped | targets.keys(), ticks, targets)
            if ticks is not None:
                ticks.collect({s: q for s, q in targets.items() if s in ticks.frames}, received_at)
            publish_bars(live, initialized, closed, active, mapped, boundary, minute_boundary != boundary)
            minute_boundary = boundary
            if status_due:
                state = 'syncing' if active else 'closed' if live.symbols else 'idle'
                emit('status', state=state, message='实时订阅已连接' if active else '休市，等待下个同步窗口' if live.symbols else '添加自选后自动订阅', active=len(active))
                last_status = time.monotonic()
    finally:
        api.close()
