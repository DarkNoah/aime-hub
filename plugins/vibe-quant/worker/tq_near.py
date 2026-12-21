"""Local front-month symbols. Only dated contracts are sent to TqSdk."""
import re
from dataclasses import dataclass
from datetime import datetime

from common import TZ, emit, instrument, number

PREFIX = 'NEAR@'
FUTURE = re.compile(r'((?:CFFEX|SHFE|DCE|CZCE|INE|GFEX)\.[A-Za-z]+(?:-[A-Za-z]+)?)\d{3,4}')


def roll_at(row):
    expiry = number(row.get('expire_datetime'))
    if not expiry or expiry <= 0:
        return None
    # Keep the final day session. Night trading belongs to the next trading day.
    return datetime.fromtimestamp(expiry, TZ).replace(hour=18, minute=0, second=0, microsecond=0).timestamp()


def front_months(rows, now):
    """Group across catalog batches. Never compare three-digit CZCE codes as strings."""
    fronts = {}
    for row in rows:
        if row['ins_class'] != 'FUTURE' or row.get('expired'):
            continue
        match = FUTURE.fullmatch(row['instrument_id'])
        end = roll_at(row)
        if not match or not end or end <= now:
            continue
        year, month = number(row.get('delivery_year')), number(row.get('delivery_month'))
        expiry = datetime.fromtimestamp(end, TZ)
        if not year or not month or not 1 <= month <= 12:
            year, month = expiry.year, expiry.month
        key = (year, month, end, row['instrument_id'])
        symbol = PREFIX + match[1]
        if symbol not in fronts or key < fronts[symbol][0]:
            fronts[symbol] = (key, row)
    return {symbol: row for symbol, (_, row) in fronts.items()}


def near_instrument(symbol, row):
    exchange, product = symbol[len(PREFIX):].split('.')
    name = row.get('instrument_name')
    suffix = row['instrument_id'].removeprefix(f'{exchange}.{product}')
    base = name.removesuffix(suffix).strip() if isinstance(name, str) else ''
    record = instrument(symbol, (base or product) + '近月连续', 'continuous', product,
                        row.get('price_tick'), row['instrument_id'])
    record['exchange'] = exchange
    multiple = number(row.get('volume_multiple'))
    if multiple and multiple > 0:
        record['volumeMultiple'] = multiple
    return record


@dataclass(frozen=True)
class NearMonth:
    symbol: str
    actual: str
    start: float
    end: float

    def contains(self, stamp):
        return stamp is not None and self.start <= stamp < self.end


async def resolve_month(api, symbol, now):
    exchange, product = symbol[len(PREFIX):].split('.')
    # Include delisted contracts to bound the initial history of this leg.
    codes = await api.query_quotes(ins_class='FUTURE', exchange_id=exchange, product_id=product)
    rows = []
    for offset in range(0, len(codes), 300):
        batch = codes[offset:offset + 300]
        frame = await api.query_symbol_info(batch)
        records = frame.to_dict('records')
        if {row['instrument_id'] for row in records} != set(batch):
            raise ValueError('Incomplete TqSdk futures batch')
        rows.extend(records)
    front = front_months(rows, now).get(symbol)
    if not front:
        return None
    # Ignore unrelated rows even if the provider returns other products.
    previous = None
    for row in rows:
        match = FUTURE.fullmatch(row['instrument_id'])
        if not match or PREFIX + match[1] != symbol or row['ins_class'] != 'FUTURE':
            continue
        end = roll_at(row)
        if end and end <= now:
            previous = max(previous or 0, end)
        elif row.get('expired'):
            # Missing expiry, or delisted between the close and the night session.
            previous = now
            break
    today = datetime.fromtimestamp(now, TZ).replace(hour=0, minute=0, second=0, microsecond=0)
    return NearMonth(symbol, front['instrument_id'], previous or today.timestamp(), roll_at(front))


class NearMonths:
    """Resolve only requested families without blocking ordinary subscriptions."""
    def __init__(self, api):
        self.api = api
        self.months = {}
        self.pending = set()
        self.retry = {}
        self.changed = False
        self.next_check = 0

    async def load(self, symbol, now):
        try:
            month = await resolve_month(self.api, symbol, now)
            if month:
                self.months[symbol] = month
                self.retry.pop(symbol, None)
                self.changed = True
                return
        except Exception:
            # A failed optional lookup must not tear down the shared quote session.
            pass
        finally:
            self.pending.discard(symbol)
        self.retry[symbol] = now + 60
        self.next_check = min(self.next_check, self.retry[symbol])
        emit('status', state='error', message=f'{symbol} 近月合约暂不可用，稍后重试', active=0)

    def update(self, plan, now):
        requested = {s for key in ('symbols', 'paper', 'references')
                     for s in plan.get(key, ()) if s.startswith(PREFIX)}
        self.changed = False
        self.next_check = float('inf')
        selected = {}
        for symbol in requested:
            if symbol in self.months and self.months[symbol].end <= now:
                del self.months[symbol]
            if self.retry.get(symbol, 0) > now:
                self.next_check = min(self.next_check, self.retry[symbol])
            elif symbol not in self.months and symbol not in self.pending:
                self.pending.add(symbol)
                self.api.create_task(self.load(symbol, now))
            if symbol in self.months:
                selected[symbol] = self.months[symbol]
                self.next_check = min(self.next_check, selected[symbol].end)
        return selected
