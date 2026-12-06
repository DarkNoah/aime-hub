"""Published formula factors, with a causal multi-instrument evaluation entry point."""
from math import isfinite
from datetime import datetime
from zoneinfo import ZoneInfo

from ..factors import Factor
from .parser import parse, inspect


def period_key(bar):
    if bar.duration == 86400:
        return bar.trading_day
    zone = 'UTC' if bar.symbol.endswith('-PERP') else 'Asia/Shanghai'
    return datetime.fromtimestamp(bar.time, ZoneInfo(zone)).isoformat(timespec='seconds')


def market_kind(symbol):
    if symbol.startswith('BINANCE.'):
        return 'perpetual' if symbol.endswith('-PERP') else 'spot'
    return 'futures'


class ExpressionFactor(Factor):
    expression = ''
    family = 'worldquant101'

    def metadata(self):
        return inspect(parse(self.expression), self.family)

    def lookback(self, params):
        return self.metadata()['lookback']

    def compute(self, bars, params):
        if self.metadata()['cross_sectional']:
            raise ValueError('该公式需要同周期横截面，请在因子分析中选择多个合约或调用 evaluate_panel')
        panel = self.evaluate_panel({bars[0].symbol: bars}, params)
        value = panel.iloc[-1, 0]
        return float(value) if isfinite(value) else None

    def evaluate_panel(self, histories, params=None):
        """Return period × symbol values. Missing data is never filled or approximated.

        Recursive GTJA SMA is initialized at the first finite observation in each
        trailing 500-bar window. This matches the scalar Factor.evaluate contract.
        """
        import numpy as np
        import pandas as pd
        from .engine import PanelEngine
        info = self.metadata()
        rows = []
        duration = None
        if len({market_kind(s) for s in histories}) > 1:
            raise ValueError('不能混合不同交易日历的标的')
        for symbol, bars in histories.items():
            previous = None
            days = set()
            for bar in bars:
                if not bar.is_final:
                    continue
                if bar.duration not in (60, 180, 300, 900, 1800, 3600, 86400):
                    raise ValueError('内置因子仅支持分钟、小时及日线')
                if self.family == 'crypto' and (market_kind(symbol) == 'futures' or
                        ('taker_buy' not in info['fields'] and market_kind(symbol) != 'perpetual')):
                    raise ValueError('此因子需要对应的 Binance 现货或永续行情')
                if bar.symbol != symbol or (previous is not None and bar.end_time <= previous):
                    raise ValueError('因子历史必须按合约和收盘时间递增')
                key = period_key(bar)
                if key in days or (duration is not None and duration != bar.duration):
                    raise ValueError('因子面板不允许重复时间或混合周期')
                previous, duration = bar.end_time, bar.duration
                days.add(key)
                rows.append({'period': key, **{name: getattr(bar, name, None) for name in info['fields']},
                             'symbol': symbol})
        if not rows:
            raise ValueError('没有已收盘的行情')
        data = pd.DataFrame(rows)
        dates = sorted(data.period.unique())
        fields = {}
        for name in info['fields']:
            if name not in data or not data[name].notna().any():
                raise ValueError(f'公式缺少必要数据：{name}；请提供真实字段，不使用价格或成交量代理')
            fields[name] = data.pivot(index='period', columns='symbol', values=name).reindex(index=dates, columns=list(histories))
        if info['cross_sectional'] and len(histories) < 2:
            raise ValueError('横截面因子至少需要两个合约')
        # Keep the selected universe fixed. A date with absent input cannot silently
        # rank the remaining instruments as a different universe.
        valid = pd.DataFrame(True, index=dates, columns=list(histories))
        for frame in fields.values():
            valid &= frame.notna()
        if info['cross_sectional']:
            complete = valid.all(axis=1)
            fields = {name: frame.where(complete, np.nan) for name, frame in fields.items()}
        if info['recursive']:
            result = pd.DataFrame(np.nan, index=dates, columns=list(histories))
            for i in range(info['lookback']-1, len(dates)):
                window = {name: frame.iloc[i-499:i+1] for name, frame in fields.items()}
                result.iloc[i] = PanelEngine(window, self.family).evaluate(self.expression).iloc[-1]
        else:
            result = PanelEngine(fields, self.family).evaluate(self.expression)
        # Qlib supports partial rolling windows, but published factors intentionally
        # require their declared history before exposing a research observation.
        ready = valid.rolling(info['lookback'], min_periods=info['lookback']).sum() == info['lookback']
        if market_kind(next(iter(histories))) != 'futures' and info['lookback'] > 1:
            # A simultaneous outage across the universe must not compress the window.
            stamps = pd.Series([datetime.fromisoformat(d) for d in dates], index=dates)
            gaps = stamps.diff().dt.total_seconds().ne(duration)
            interrupted = gaps.rolling(info['lookback']-1, min_periods=1).max().astype(bool)
            ready.loc[interrupted, :] = False
        return result.where(ready).replace([np.inf, -np.inf], np.nan)
