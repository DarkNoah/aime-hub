"""Hosted signal monitoring. The parent handles authenticated market I/O and durable delivery."""
import contextlib
import importlib.util
import json
from datetime import datetime, timedelta
from pathlib import Path
import signal
import sys
from time import monotonic
from threading import Event as StopEvent, Lock

if __name__ == '__main__':
    sys.path.insert(0, sys.argv[1])
from quant_sdk.crypto import instrument_from_catalog
from quant_sdk.data import CONTINUOUS_PREFIXES, NEAR_INDEX_SYMBOLS
from quant_sdk.hub import event_for
from quant_sdk.models import Quote
from quant_sdk import Bar, Fees, HubClient, Instrument, RunConfig, Strategy, TradingCalendar
from quant_sdk.runtime import Runner
from strategy_entrypoint import resolve_strategy
from signal_history import BufferedEvents, MonitorHistory, history_events
from position_valuation import exit_valuation
from monitor_options import LiveOptionEvents, MarketOptionCoverage
from monitor_paper import paper_orders


class BridgeClient(HubClient):
    def __init__(self, simulated_symbol=None, execution_model='actual_contract'):
        self.sequence = 0
        self.lock = Lock()
        self.simulated_symbol = simulated_symbol
        self.execution_model = execution_model

    def instrument(self, symbol):
        metadata = super().instrument(symbol)
        # Adapt only this explicitly simulated monitor's catalog, as frozen
        # continuous-price backtests do. The shared market catalog is untouched.
        return {**metadata, 'kind': 'future'} if symbol == self.simulated_symbol else metadata

    def rules(self, symbol, resolver):
        # Index orders exist only inside this point simulation. Ordinary SDK
        # sessions retain the catalog's non-tradable index checks.
        if self.execution_model == 'points' and symbol == self.simulated_symbol:
            return resolver(symbol, self.instrument(symbol))
        return super().rules(symbol, resolver)

    def call(self, kind, **value):
        with self.lock:
            return self._call(kind, **value)

    def _call(self, kind, **value):
        self.sequence += 1
        sys.__stdout__.write(json.dumps({'id': self.sequence, 'kind': kind, **value}, ensure_ascii=False, allow_nan=False) + '\n')
        sys.__stdout__.flush()
        line = sys.stdin.readline()
        if not line:
            raise RuntimeError('Monitor host disconnected')
        response = json.loads(line)
        if response.get('id') != self.sequence or response.get('error'):
            raise RuntimeError(response.get('error', 'Invalid monitor response'))
        return response.get('value')

    def request(self, path, *, method='GET', params=None, body=None):
        if path == '/contracts' and params and params.get('symbol') in NEAR_INDEX_SYMBOLS:
            params = {**params, 'mapping': 'near_index'}
        if path == '/history' and params:
            params = {**params, 'limit': 5000}
        if path == '/history' and params and params.get('symbol') == self.simulated_symbol:
            params = {**params, 'execution_model': self.execution_model}
        return self.call('market', path=path, method=method, params=params, body=body)

    def option_quote(self, order, day, observed):
        row = self.call('option_quote', order_id=order.id, symbol=order.symbol, observed=observed)
        return Quote(order.symbol, row['time'], day, row['price']) if row else None


class ExchangeCalendar(TradingCalendar):
    def __init__(self, override=None):
        super().__init__(override or {})
        self.override = override is not None

    def _ensure(self, day):
        if day not in self.days and not self.override:
            from chinese_calendar import is_holiday
            self.days[day] = day.weekday() < 5 and not is_holiday(day)

    def _next(self, day):
        for _ in range(32):
            self._ensure(day)
            if day not in self.days:
                raise ValueError(f'Missing exchange calendar date: {day}')
            if self.days[day]:
                return day
            day += timedelta(days=1)
        raise ValueError('No trading date in calendar window')

    def trading_day(self, timestamp, *, futures=False):
        day = datetime.fromtimestamp(timestamp, self.timezone).date()
        self._ensure(day)
        self._ensure(day + timedelta(days=1))
        return super().trading_day(timestamp, futures=futures)


class SignalOutput:
    def __init__(self, client, cutoff, targets=None, risk_times=None):
        self.client, self.cutoff = client, cutoff
        self.targets = targets or {}
        self.risk_times = risk_times or {}
        self.runner = None
        self.event = None
        self.overlay_key = None
        self.dirty = True
        self.history = None

    def __call__(self, event):
        if event['type'] in ('signal', 'risk_levels'):
            self.dirty = True
        if event['type'] == 'risk_levels':
            value = event['payload']
            self.risk_times[value['id']] = getattr(self.event.payload, 'time', value['time']) if self.event and self.event.available_at == value['time'] else value['time']
        value = event['payload']
        symbol = value.get('symbol')
        if (symbol and self.runner and getattr(self.runner, 'option_router', None)
                and symbol in self.runner.data._instruments and self.runner.data.instrument(symbol).kind == 'option'
                and event['type'] in ('signal', 'fill')):
            if event['type'] == 'fill':
                self.option_fill(value)
            return
        if event['type'] != 'signal':
            return
        value = event['payload']
        symbol, kind = value.get('symbol'), value['kind']
        if not symbol:
            return
        router = getattr(self.runner, 'option_router', None)
        if router and kind in ('entry', 'exit') and router.handles(symbol):
            return
        previous = self.targets.get(symbol, 0)
        signals = []
        if kind == 'target_position':
            target = value['target']
            if previous and (previous * target <= 0 or abs(target) < abs(previous)):
                signals.append(('exit', 'long' if previous > 0 else 'short'))
            if target and (previous * target <= 0 or abs(target) > abs(previous)):
                signals.append(('entry', 'long' if target > 0 else 'short'))
            self.targets[symbol] = target
        elif kind == 'risk_exit':
            signals.append(('exit', 'long' if previous > 0 else 'short' if previous < 0 else 'unknown'))
            self.targets[symbol] = self.runner.broker.position(symbol) if self.runner else 0
        elif kind in ('entry', 'exit'):
            signals.append((kind, value.get('side') if value.get('side') in ('long', 'short') else 'unknown'))
        bars = self.runner.data.history(symbol, 60, 1) if self.runner else []
        price = value.get('trigger_price', bars[-1].close if bars else None)
        for event_type, side in signals:
            record = {'id': value['id'] + ':' + event_type, 'type': event_type,
                'side': side, 'symbol': symbol, 'time': value['time'], 'reason': str(value.get('reason', '')),
                'price': price, 'chart_time': value.get('trigger_bar_time', getattr(self.event.payload, 'time', value['time']) if self.event else value['time'])}
            if event_type == 'exit':
                if value.get('exit_note'):
                    record['exit_note'] = value['exit_note']
                pnl = exit_valuation(self.runner, value, side, price)
                if pnl is not None:
                    record['pnl'] = pnl
            if self.history:
                self.history.signal(record)
            # Historical records are persisted, but never replay old notifications.
            if value['time'] > self.cutoff:
                self.client.call('signal', signal=record)

    def option_fill(self, fill):
        item = self.runner.data.instrument(fill['symbol'])
        opening = fill['offset'] == 'open'
        self.dirty = True
        self.targets[item.symbol] = self.runner.broker.position(item.symbol)
        signal = next((s for s in reversed(self.runner.signals) if s['id'] == fill['signal_id']), {})
        record = {'id': fill['id'] + ':' + fill['signal_id'], 'type': 'entry' if opening else 'exit',
                  'side': 'long' if item.option_right == 'C' else 'short', 'symbol': item.symbol,
                  'time': fill['time'], 'chart_time': fill.get('exit_bar_time', fill['time']),
                  'price': fill['price'], 'reason': fill.get('exit_reason') or signal.get('reason', '')}
        if signal.get('chart_symbol'):
            record.update(chart_symbol=signal['chart_symbol'], chart_price=signal['chart_price'],
                          chart_time=signal['chart_time'])
        elif self.runner.option_router._routed_signal(fill['signal_id']):
            # An explicit premium protection has no source-side trigger price.
            # Keep its own trigger candle and display an observed chart reference.
            router = self.runner.option_router
            reference = router._reference_at(router.signal, fill['time'], at_open=fill.get('exit_time_precision') == 'open')
            record.update(chart_symbol=router.signal, chart_price=reference[1] if reference else None,
                          chart_time=fill.get('trigger_bar_time') or record['chart_time'])
        if not opening:
            record['pnl'] = {'value': fill['net_pnl'], 'unit': 'currency', 'basis': 'realized'}
            if note := fill.get('exit_note') or signal.get('exit_note'):
                record['exit_note'] = note
        if self.history:
            self.history.signal(record)
        if self.event and self.event.available_at > self.cutoff:
            self.client.call('signal', signal=record)

    def flush_overlay(self, chart_symbol):
        if not self.dirty and (self.overlay_key == '[]' or not self.event or not isinstance(self.event.payload, Bar)):
            return
        self.dirty = False
        runner = self.runner
        active = {lot.signal_id for lot in runner.broker.lots}
        active.update(order.signal_id for order in runner.broker.orders if order.status == 'pending' and order.target)
        active.difference_update(order.risk_entry_signal_id for order in runner.broker.orders if order.risk_entry_signal_id)
        targets = {value['id']: value.get('target', 0) for value in runner.signals if value['kind'] == 'target_position'}
        latest = {}
        for record in runner.risk_levels:
            latest[(record['symbol'], record['entry_signal_id'])] = record
        levels = []
        for (symbol, entry), record in latest.items():
            if entry not in active:
                continue
            if record.get('execution_symbol') and record.get('chart_symbol') == chart_symbol:
                levels.append({**record, 'chart_time': self.risk_times.get(record['id'], record['time'])})
                continue
            if targets.get(entry, 0) * self.targets.get(symbol, 0) <= 0:
                continue
            offset = runner.data.chart_offset(chart_symbol, symbol)
            levels.append({**record,
                'chart_time': self.risk_times.get(record['id'], record['time']),
                'chart_stop_loss': None if offset is None or record['stop_loss'] is None else record['stop_loss'] + offset,
                'chart_take_profit': None if offset is None or record['take_profit'] is None else record['take_profit'] + offset,
            })
        key = json.dumps(levels, sort_keys=True)
        if key != self.overlay_key:
            self.client.call('overlay', overlay={'updated_at': runner.data.now, 'levels': levels})
            self.overlay_key = key


def main():
    directory = Path(sys.argv[2])
    config = json.loads((directory / 'config.json').read_text())
    saved = json.loads((directory / 'checkpoint.json').read_text()) if (directory / 'checkpoint.json').exists() else None
    # Rebuild pre-v3 checkpoints once under the corrected SDK restore lifecycle.
    # Keep SDK compatibility checks intact; stable trade/signal IDs replace the
    # same history records and historical replay never sends notifications.
    if saved and saved.get('history_version') != 3:
        saved = None
    execution_model = config.get('execution_model', 'actual_contract')
    if execution_model not in ('actual_contract', 'continuous_price', 'points'):
        raise ValueError('Unknown execution model')
    points = execution_model == 'points'
    simulated = execution_model in ('continuous_price', 'points')
    if execution_model == 'continuous_price' and not config['symbol'].startswith(CONTINUOUS_PREFIXES):
        raise ValueError('连续价格模拟仅适用于主连或近月标的')
    if saved and saved['runner']['manifest']['params'].get('execution_model', 'actual_contract') != execution_model:
        raise ValueError('历史计算口径已变更，请移除后重新添加策略提示')
    stop = StopEvent()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    spec = importlib.util.spec_from_file_location('saved_strategy', directory / 'strategy.py')
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    strategy = resolve_strategy(module, Strategy)()
    client = BridgeClient(config['symbol'] if simulated else None, execution_model)
    calendar = ExchangeCalendar(config.get('calendar'))

    def rules(symbol, metadata):
        if points and symbol == config['symbol']:
            return Instrument(symbol, 'future', price_tick=metadata['priceTick'],
                              multiplier=1, margin_rate=1, lot_size=1, t_plus_one=False)
        values = dict(config['rules'])
        values['fees'] = Fees(**values['fees'])
        if config.get('option_execution') and (metadata.get('assetClass') == 'index' or symbol.startswith(('SSE.000', 'SZSE.399'))):
            values['tradable'] = False
        if metadata['kind'] == 'crypto':
            return instrument_from_catalog(symbol, metadata, values['fees'], config.get('crypto', {}))
        if metadata['kind'] == 'stock':
            values['multiplier'] = values['margin_rate'] = 1
        # This monitor alone treats the continuous price series as a synthetic future.
        kind = 'future' if simulated and symbol == config['symbol'] else metadata['kind']
        return Instrument(symbol, kind, price_tick=metadata['priceTick'], **values)

    client.allow_missing_mappings = bool(config.get('option_execution'))
    with client.stream([config['symbol']], calendar=calendar, rules=rules,
                       duration=config['duration'], stop_event=stop) as stream:
        source = stream
        if config.get('option_execution'):
            stream.reference_minutes = True
            retained = None
            if saved:
                bound = (saved['runner'].get('option_binding') or {}).get('contract')
                for meta in saved['runner']['manifest']['instruments']:
                    if meta['symbol'] == bound:
                        retained = Instrument(**{**meta, 'fees': Fees(**meta['fees'])})
                        break
            source = LiveOptionEvents(stream, client, config['symbol'], Fees(**config['rules']['fees']), calendar, retained)
        with BufferedEvents(source, directory / 'live-events.jsonl') as live:
            bounds = client.request('/history/range', params={'symbol': config['symbol'], 'duration': config['duration']})
            first = bounds['start'] if bounds.get('start') is not None else stream.cutoff
            output = SignalOutput(client, stream.cutoff, saved.get('targets') if saved else None, saved.get('risk_times') if saved else None)
            if saved:
                checkpoint = directory / 'sdk-checkpoint.json'
                checkpoint.write_text(json.dumps(saved['runner']))
                runner = Runner.restore(strategy, checkpoint, output_dir=directory / 'runs', on_event=output)
            else:
                runner = Runner(strategy, stream.instruments, mode='backtest' if simulated else 'paper',
                    config=RunConfig(initial_cash=config['initial_cash'], start=first, checkpoint_interval=60,
                                     annualization=365 if config['symbol'].startswith('BINANCE.') else 252,
                                     benchmark_symbol=config['symbol'], pnl_mode='points' if points else 'currency',
                                     option_execution=config.get('option_execution'),
                                     participation_rate=config.get('participation_rate', 0.1 if config.get('option_execution') else 1),
                                     slippage_ticks=config.get('slippage_ticks', 0),
                                     point_cost=config.get('point_cost', 0)),
                    params={**config['parameters'], 'symbol':config['symbol'], 'duration':config['duration'], 'execution_model':execution_model},
                    output_dir=directory / 'runs', on_event=output)
            if runner.option_router:
                # The creation API verified the product. A missing chain for this
                # particular minute or month must never turn into a futures order.
                runner.option_router.known.add(config['symbol'])
            output.runner = runner
            checkpoint = runner.checkpoint
            history = MonitorHistory(client, runner, first, saved.get('history') if saved else None)
            output.history = history
            preparing = True
            checkpoint_at = monotonic()

            def persist():
                nonlocal checkpoint_at
                if preparing and monotonic() - checkpoint_at < 10:
                    runner._checkpoint_at = runner.data.now
                    return runner.directory / 'checkpoint.json'
                orders = []
                # Account binding can change without restarting this calculation.
                if not preparing and not points and output.event:
                    orders = paper_orders(runner.broker, output.event.available_at)
                history.flush(force=True)
                retained = {value['id'] for value in runner.risk_levels}
                output.risk_times = {key: value for key, value in output.risk_times.items() if key in retained}
                for name in ('events.jsonl', 'outputs.jsonl'):
                    path = runner.directory / name
                    if path.exists() and path.stat().st_size > 16 * 1024 * 1024:
                        path.write_text('')
                history.compact_option_minutes()
                result = checkpoint()
                client.call('checkpoint', checkpoint={'runner': json.loads(result.read_text()),
                    'targets': output.targets, 'risk_times': output.risk_times,
                    'history_version': 3, 'history': history.state,
                    **({'paper_orders': orders} if orders else {})})
                checkpoint_at = monotonic()
                return result
            runner.checkpoint = persist
            # Continuous-price history uses backtest semantics for strategy guards,
            # while this hosted runner still checkpoints and consumes new live bars.
            def maybe_checkpoint():
                if runner.output_events or runner.data.now - runner._checkpoint_at >= runner.config.checkpoint_interval:
                    persist()
            runner._maybe_checkpoint = maybe_checkpoint
            runner.stop_event = stop
            through = history.state.get('through', 0)
            resume_at = max(saved['runner']['now'], through) if saved else 0
            start = max(first, resume_at - 86400) if saved else first
            coverage = MarketOptionCoverage(runner)
            if start < stream.cutoff:
                events = history_events(client, runner, config['symbol'], config['duration'],
                                        start, stream.cutoff, calendar, rules)
                for raw in events:
                    live.check()
                    if stop.is_set():
                        return
                    if (saved and runner.option_router and through and through < raw.available_at < resume_at
                            and resume_at - raw.available_at < 60
                            and isinstance(raw.payload, Bar)):
                        # A quote or instrument update may have checkpointed after
                        # the minute closed but before its source batch qualified.
                        raw = event_for(raw.payload, resume_at)
                    elif saved and raw.available_at < resume_at:
                        if not (config['symbol'].startswith('BINANCE.') and isinstance(raw.payload, Bar)):
                            continue
                        series = runner.data.history(raw.payload.symbol, raw.payload.duration, 1)
                        # Only recover the candle that straddled the last checkpoint.
                        # Earlier history may have been compacted out of the saved data.
                        if (raw.payload.end_time < resume_at - raw.payload.duration
                                or (series and raw.payload.time <= series[-1].time)):
                            continue
                        raw = event_for(raw.payload, resume_at)

                    for event in coverage.accept(raw):
                        output.event = event
                        runner.process(event)
                        history.flush()
            if runner.option_router:
                # The input scan can advance even when no option minute qualified.
                history.state['through'] = stream.cutoff
                runner.start()
            history.replaying = False
            preparing = False
            runner._deliver()
            output.flush_overlay(config['symbol'])
            runner.checkpoint()
            client.call('ready')
            if runner.option_router:
                runner.broker.option_quote = client.option_quote
                source.holding = runner.option_router.holding()
            runner.start()
            for raw in live:
                if stop.is_set():
                    break
                for event in coverage.accept(raw, live=True):
                    output.event = event
                    if (runner.option_router and isinstance(event.payload, Bar)
                            and event.payload.symbol == config['symbol']):
                        history.state['through'] = event.payload.end_time
                    # Startup may read the adjacent, pre-cutoff minute to seed selection.
                    # It cannot activate a strategy callback or a historical order.
                    seed = bool(runner.option_router and isinstance(event.payload, Bar)
                                and event.payload.end_time <= stream.cutoff)
                    runner.process(event, warmup=seed)
                    if runner.option_router:
                        source.holding = runner.option_router.holding()
                    output.flush_overlay(config['symbol'])
                    history.flush(force=bool(history.pending))
                if runner.option_router and isinstance(raw.payload, Bar) and raw.payload.symbol == config['symbol']:
                    if monotonic() - checkpoint_at >= 60:
                        runner.checkpoint()
            runner.checkpoint()
            runner.journal.close()


if __name__ == '__main__':
    # User print output is never interpreted as host commands.
    with contextlib.redirect_stdout(sys.stderr):
        main()
