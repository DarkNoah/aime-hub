"""Causal protective levels shared by execution, exported results and charts."""
from dataclasses import dataclass, replace
from hashlib import sha256
import json

from .models import finite


@dataclass(frozen=True)
class RiskLevels:
    """A complete replacement of the levels for an entry; None clears a level.

    entry_id accepts the ID from orders.target_position or an opening fill's
    signal_id. Omit it to update all currently open entries for this symbol.
    pnl_override is the final net P&L for each protected entry. A side-specific
    stop_loss_pnl or take_profit_pnl takes precedence, including zero.
    """
    symbol: str
    stop_loss: float | None = None
    take_profit: float | None = None
    entry_id: str | None = None
    stop_loss_note: str = ''
    take_profit_note: str = ''
    pnl_override: float | None = None
    stop_loss_pnl: float | None = None
    take_profit_pnl: float | None = None

    def __post_init__(self):
        if not self.symbol or (self.entry_id is not None and not self.entry_id):
            raise ValueError('Risk levels require a symbol and a valid entry ID')
        for name in ('stop_loss_note', 'take_profit_note'):
            if not isinstance(getattr(self, name), str):
                raise ValueError(f'Invalid {name}: expected text')
        for name in ('stop_loss', 'take_profit', 'pnl_override', 'stop_loss_pnl', 'take_profit_pnl'):
            value = getattr(self, name)
            if value is not None:
                if isinstance(value, bool):
                    raise ValueError(f'Invalid {name}')
                finite(value, name)


def exit_terms(record: dict, reason: str) -> dict:
    """Keep legacy signal identities when the triggered side uses the defaults."""
    terms = {}
    if note := record.get(f'{reason}_note'):
        terms['exit_note'] = note
    amount = record.get(f'{reason}_pnl')
    if amount is not None:
        terms['pnl_override'] = amount
    return terms


def publish(context, levels: RiskLevels, *, active_from=None) -> None:
    runner = context._runner
    if context.warming_up or not context.event_id:
        raise ValueError('Risk levels require an active event callback')
    router = runner.option_router
    routed = router and router.handles(levels.symbol)
    if router and (routed or levels.symbol == router.state.get('contract')):
        levels = replace(levels, stop_loss_pnl=None, take_profit_pnl=None, pnl_override=None)
    item = context.data.instrument(levels.symbol)
    if not routed and not runner.broker.points and (not item.tradable or item.kind == 'continuous'):
        raise ValueError('Risk levels require the actual tradable instrument')
    if routed:
        entry = router.state.get('entry')
        if not entry or levels.entry_id not in (None, entry, f"{entry}:{router.state['contract']}:1"):
            return
        entries = [entry]
    elif levels.entry_id is None:
        entries = sorted({lot.signal_id for lot in runner.broker.lots if lot.symbol == levels.symbol})
        if not entries:
            raise ValueError('No open entry; pass entry_id from orders.target_position')
    else:
        entry = next((order.signal_id for order in runner.broker.orders if order.id == levels.entry_id), levels.entry_id)
        signal = next((s for s in reversed(runner.signals) if s['id'] == entry), None)
        if (not signal or signal['kind'] != 'target_position' or signal.get('symbol') != levels.symbol
                or not signal.get('target')):
            raise ValueError('Risk levels must reference a nonzero target_position for this instrument')
        entries = [entry]
    terms = {}
    for side in ('stop_loss', 'take_profit'):
        if getattr(levels, side) is None:
            continue
        if note := getattr(levels, f'{side}_note'):
            terms[f'{side}_note'] = note
        amount = getattr(levels, f'{side}_pnl')
        if amount is None:
            amount = levels.pnl_override
        if amount is not None:
            terms[f'{side}_pnl'] = amount
    for entry in entries:
        payload = {'event_id': context.event_id, 'time': context.now, 'symbol': levels.symbol,
                   'entry_signal_id': entry, 'stop_loss': levels.stop_loss, 'take_profit': levels.take_profit, **terms}
        if routed:
            payload['execution_symbol'] = router.state['contract']
            offset = context.data.chart_offset(router.signal, levels.symbol)
            payload.update(chart_symbol=router.signal,
                           chart_stop_loss=levels.stop_loss + offset if levels.stop_loss is not None and offset is not None else None,
                           chart_take_profit=levels.take_profit + offset if levels.take_profit is not None and offset is not None else None)
        if active_from is not None:
            payload['active_from'] = active_from
        identity = sha256(json.dumps([runner.source_hash, runner.manifest['params'], payload, len(runner.risk_levels)],
                                    sort_keys=True, allow_nan=False).encode()).hexdigest()
        record = {'id': identity, **payload}
        runner.risk_levels.append(record)
        if routed:
            router.state['source_levels'] = record
        runner.broker.protection.update(record)
        runner._output('risk_levels', record)


def accept(context, value) -> None:
    if isinstance(value, RiskLevels):
        values = [value]
    elif isinstance(value, (list, tuple)) and any(isinstance(item, RiskLevels) for item in value):
        if not all(isinstance(item, RiskLevels) for item in value):
            raise TypeError('RiskLevels return lists cannot mix other result types')
        values = value
    else:
        # Older SDK versions ignored callback return values (e.g. an order ID).
        return
    for item in values:
        publish(context, item)
