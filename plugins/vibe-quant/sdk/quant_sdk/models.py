"""Wire types use UTC epoch seconds, explicit trading dates and immutable records."""
from dataclasses import asdict, dataclass, field
from datetime import date
from math import isfinite
from re import fullmatch
from typing import Any, Literal


def finite(value: float, name: str, positive: bool = False) -> None:
    if not isfinite(value) or (positive and value <= 0):
        raise ValueError(f"Invalid {name}")


@dataclass(frozen=True)
class Fees:
    per_unit: float = 0.0
    rate: float = 0.0
    minimum: float = 0.0
    close_today_per_unit: float | None = None
    close_today_rate: float | None = None
    sell_tax_rate: float = 0.0
    mode: Literal['fixed', 'rate', 'combined'] = 'combined'

    def __post_init__(self):
        if self.mode not in ('fixed', 'rate', 'combined'):
            raise ValueError('Invalid fee mode')
        for name, value in asdict(self).items():
            if name == 'mode':
                continue
            if value is not None and (not isfinite(value) or value < 0):
                raise ValueError(f"Invalid fee {name}")


@dataclass(frozen=True)
class Instrument:
    symbol: str
    kind: Literal['stock', 'future', 'continuous', 'option', 'crypto']
    price_tick: float
    multiplier: float | None = None
    lot_size: int | None = None
    margin_rate: float | None = None
    t_plus_one: bool | None = None
    tradable: bool = True
    fees: Fees = field(default_factory=Fees)

    option_underlying: str = ''
    option_right: Literal['C', 'P'] | None = None
    strike: float | None = None
    expiry_day: str | None = None

    crypto_rules: dict | None = None
    default_leverage: int = 1
    maintenance_rate: float = 0.005

    @property
    def perpetual(self):
        return self.kind == 'crypto' and self.symbol.endswith('-PERP')

    @property
    def cash_asset(self):
        return self.kind in ('stock', 'option') or (self.kind == 'crypto' and not self.perpetual)

    def __post_init__(self):
        if self.kind == 'crypto' and self.crypto_rules is not None:
            if not fullmatch(r'BINANCE\.[A-Z0-9]+USDT(?:-PERP)?', self.symbol):
                raise ValueError('Unsupported Binance instrument')
            if not {'step', 'min', 'max', 'minNotional'} <= self.crypto_rules.keys():
                raise ValueError('Missing required Binance quantity or notional filter')
            for key in ('step', 'max'):
                finite(self.crypto_rules[key], key, positive=True)
            for key in ('min', 'minNotional', 'maxNotional'):
                if key in self.crypto_rules:
                    value = self.crypto_rules[key]
                    finite(value, key)
                    if value < 0:
                        raise ValueError(f'Invalid {key}')
            if self.crypto_rules.get('min', 0) > self.crypto_rules['max']:
                raise ValueError('Invalid Binance quantity range')
            if type(self.default_leverage) is not int or not 1 <= self.default_leverage <= 125:
                raise ValueError('Invalid default leverage')
            if not 0 < self.maintenance_rate < 1 / self.default_leverage:
                raise ValueError('Maintenance margin must be below initial margin')
            if self.multiplier not in (None, 1) or self.t_plus_one:
                raise ValueError('Crypto quantities are base asset units and settle immediately')
        if self.kind == 'option':
            if not self.option_underlying or self.option_right not in ('C', 'P') or self.multiplier is None:
                raise ValueError('Option requires underlying, right and premium multiplier')
            finite(self.strike or 0, 'strike', positive=True)
            if self.expiry_day:
                date.fromisoformat(self.expiry_day)
        if not self.symbol or self.kind not in ('stock', 'future', 'continuous', 'option', 'crypto'):
            raise ValueError('Unsupported instrument')
        if self.kind == 'future' and (self.multiplier is None or self.margin_rate is None):
            raise ValueError('Futures require explicit multiplier and margin_rate')
        for name, default in (('multiplier', 1.0), ('margin_rate', 1.0),
                              ('lot_size', 100 if self.kind == 'stock' else 1),
                              ('t_plus_one', self.kind == 'stock')):
            if getattr(self, name) is None:
                object.__setattr__(self, name, default)
        for name in ('price_tick', 'multiplier', 'margin_rate'):
            finite(getattr(self, name), name, positive=True)
        if self.margin_rate > 1 or type(self.lot_size) is not int or self.lot_size < 1:
            raise ValueError('Invalid margin rate or lot size')
        if type(self.t_plus_one) is not bool or type(self.tradable) is not bool:
            raise ValueError('Invalid instrument flags')
        if self.kind == 'continuous' or (self.kind == 'crypto' and not self.crypto_rules):
            object.__setattr__(self, 'tradable', False)


@dataclass(frozen=True)
class Bar:
    symbol: str
    time: float
    end_time: float
    trading_day: str
    duration: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    is_final: bool = True
    # Optional research inputs. Never synthesize these from OHLC prices.
    amount: float | None = None
    vwap: float | None = None
    cap: float | None = None
    sector: str | None = None
    industry: str | None = None
    subindustry: str | None = None
    benchmark_open: float | None = None
    benchmark_close: float | None = None
    mkt: float | None = None
    smb: float | None = None
    hml: float | None = None

    # Cumulative contracts traded on this exchange trading day through this minute.
    day_volume: float | None = None

    # (open, high, low, close) mark prices and actual funding observations for a closed execution minute.
    mark_ohlc: tuple[float, ...] | None = None
    funding: tuple[tuple[float, float, float], ...] = ()

    funding_rate: float | None = None
    open_interest: float | None = None
    taker_buy: float | None = None
    spot_close: float | None = None

    def __post_init__(self):
        if (self.symbol.startswith('BINANCE.') and self.vwap is None
                and self.amount is not None and self.amount > 0 and self.volume > 0):
            object.__setattr__(self, 'vwap', self.amount / self.volume)
        if self.mark_ohlc is not None:
            marks = tuple(self.mark_ohlc)
            if len(marks) != 4 or not all(isfinite(v) and v > 0 for v in marks) or not (
                    marks[2] <= min(marks[0], marks[3]) <= max(marks[0], marks[3]) <= marks[1]):
                raise ValueError('Invalid Binance mark prices')
            object.__setattr__(self, 'mark_ohlc', marks)
        if self.funding:
            rows = tuple(tuple(row) for row in self.funding)
            if any(not (self.time <= t < self.end_time and isfinite(rate) and isfinite(mark) and mark > 0)
                   for t, rate, mark in rows):
                raise ValueError('Invalid Binance funding observation')
            object.__setattr__(self, 'funding', rows)
        if self.day_volume is not None and (not isfinite(self.day_volume) or self.day_volume < self.volume):
            raise ValueError('Invalid cumulative trading-day volume')
        for name in ('time', 'end_time', 'open', 'high', 'low', 'close', 'volume'):
            finite(getattr(self, name), name)
        for name in ('amount', 'vwap', 'funding_rate', 'open_interest', 'taker_buy', 'spot_close', 'cap', 'benchmark_open', 'benchmark_close', 'mkt', 'smb', 'hml'):
            if getattr(self, name) is not None:
                finite(getattr(self, name), name)
        if (self.end_time <= self.time or self.duration <= 0 or self.volume < 0
                or self.low > min(self.open, self.close) or self.high < max(self.open, self.close)):
            raise ValueError('Invalid bar')


@dataclass(frozen=True)
class Quote:
    symbol: str
    time: float
    trading_day: str
    last: float | None = None
    bid: float | None = None
    ask: float | None = None

    def __post_init__(self):
        finite(self.time, 'quote time')
        for name in ('last', 'bid', 'ask'):
            if getattr(self, name) is not None:
                finite(getattr(self, name), name)


@dataclass(frozen=True)
class Roll:
    symbol: str
    contract: str
    time: float
    trading_day: str

    def __post_init__(self):
        finite(self.time, 'roll time')
        # An empty observed mapping invalidates the previous main contract.
        if not self.symbol or not isinstance(self.contract, str):
            raise ValueError('Invalid continuous symbol or actual contract')


@dataclass(frozen=True)
class InstrumentUpdate:
    symbol: str
    time: float
    trading_day: str
    instrument: Instrument

    def __post_init__(self):
        finite(self.time, 'instrument time')
        if self.symbol != self.instrument.symbol:
            raise ValueError('Instrument identity mismatch')


def instrument_payload(item):
    wire = asdict(item)
    if not item.crypto_rules:
        for key in ('crypto_rules', 'default_leverage', 'maintenance_rate'):
            wire.pop(key)
    return wire


def event_payload(value):
    wire = asdict(value)
    if isinstance(value, Bar) and value.day_volume is None:
        # Preserve IDs and checkpoint digests for bars recorded before this optional field.
        wire.pop('day_volume')
    if isinstance(value, Bar):
        if value.mark_ohlc is None:
            wire.pop('mark_ohlc')
        if not value.funding:
            wire.pop('funding')
    if isinstance(value, InstrumentUpdate):
        wire['instrument'] = instrument_payload(value.instrument)
    return wire


@dataclass(frozen=True)
class Event:
    id: str
    available_at: float
    payload: Bar | Quote | Roll | InstrumentUpdate

    def __post_init__(self):
        finite(self.available_at, 'available_at')
        if not self.id or len(self.payload.trading_day) != 10:
            raise ValueError('Event identity and trading day are required')
        date.fromisoformat(self.payload.trading_day)
        observed = self.payload.end_time if isinstance(self.payload, Bar) and self.payload.is_final else self.payload.time
        if self.available_at < observed:
            raise ValueError('Event is available before its source time')

    def to_dict(self) -> dict[str, Any]:
        return {'id': self.id, 'available_at': self.available_at,
                'type': type(self.payload).__name__.lower(), 'payload': event_payload(self.payload)}

    @classmethod
    def from_dict(cls, value: dict[str, Any]) -> 'Event':
        types = {'bar': Bar, 'quote': Quote, 'roll': Roll, 'instrumentupdate': InstrumentUpdate}
        payload = dict(value['payload'])
        if value['type'] == 'instrumentupdate':
            item = payload['instrument']
            payload['instrument'] = Instrument(**{**item, 'fees': Fees(**item.get('fees', {}))})
        return cls(value['id'], value['available_at'], types[value['type']](**payload))


@dataclass(frozen=True)
class OptionExecution:
    mode: Literal['time_value_third'] = 'time_value_third'
    stop_loss_pct: float | None = None
    take_profit_pct: float | None = None

    def __post_init__(self):
        if self.mode != 'time_value_third':
            raise ValueError('Unknown option selection mode')
        for name in ('stop_loss_pct', 'take_profit_pct'):
            value = getattr(self, name)
            if value is not None:
                if type(value) not in (int, float):
                    raise ValueError(f'Invalid {name}')
                finite(value, name, positive=True)
        if self.stop_loss_pct is not None and self.stop_loss_pct >= 100:
            raise ValueError('Invalid option execution settings')


@dataclass(frozen=True)
class RunConfig:
    initial_cash: float = 100_000.0
    start: float | None = None
    end: float | None = None
    slippage_ticks: float = 0.0
    participation_rate: float = 1.0
    annualization: int = 252
    risk_free_rate: float = 0.0
    benchmark_symbol: str | None = None
    history_limit: int = 10_000
    execution_duration: int = 60
    checkpoint_interval: float = 5.0
    dedup_limit: int = 50_000
    pnl_mode: Literal['currency', 'points'] = 'currency'
    point_cost: float = 0.0
    option_execution: OptionExecution | None = None

    def __post_init__(self):
        if isinstance(self.option_execution, dict):
            object.__setattr__(self, 'option_execution', OptionExecution(**{
                k: v for k, v in self.option_execution.items() if k not in ('profile', 'iv_preference', 'target_leverage')}))
        if self.option_execution is not None and (not isinstance(self.option_execution, OptionExecution)
                or self.pnl_mode != 'currency' or self.execution_duration != 60):
            raise ValueError('Automatic option execution requires currency accounting and one-minute fills')
        if self.pnl_mode not in ('currency', 'points'):
            raise ValueError('Invalid P&L mode')
        finite(self.point_cost, 'point_cost')
        if self.point_cost < 0:
            raise ValueError('Point cost must be nonnegative')
        finite(self.initial_cash, 'initial_cash', True)
        finite(self.slippage_ticks, 'slippage_ticks')
        finite(self.risk_free_rate, 'risk_free_rate')
        finite(self.checkpoint_interval, 'checkpoint_interval', True)
        if (self.slippage_ticks < 0 or not 0 < self.participation_rate <= 1
                or self.annualization <= 0 or self.history_limit < 1 or self.execution_duration <= 0):
            raise ValueError('Invalid run configuration')
        for name in ('history_limit', 'annualization', 'execution_duration', 'dedup_limit'):
            if type(getattr(self, name)) is not int or getattr(self, name) < 1:
                raise ValueError(f'Invalid {name}')
        for value in (self.start, self.end):
            if value is not None:
                finite(value, 'run time')
        if self.start is not None and self.end is not None and self.end < self.start:
            raise ValueError('End precedes start')
