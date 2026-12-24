import type { StrategyNotifications } from './strategy-notifications.js';
import type { MarketSignalNotification } from '@aime/shared/notifications';
import type {
  BacktestInput,
  RiskLevelRecord,
  TradeRecord,
} from './strategy-types.js';
import type { Engine } from './shared.js';
import {
  continuousFamily,
  DURATIONS,
  MONTH_DURATION,
  NEAR_PREFIX,
} from './shared.js';

/** Strategy parameters set the calculation period independently of chart zoom. */
export function strategyHintDuration(parameters?: Record<string, unknown>) {
  const value = parameters?.duration;
  const duration =
    typeof value === 'number' || typeof value === 'string'
      ? Number(value)
      : NaN;
  return DURATIONS.find((item) => item !== MONTH_DURATION && item === duration);
}

/** The runner injects the instrument and execution model from the monitor. */
export function monitorParameters(
  parameters: Record<string, unknown>,
  duration: number = strategyHintDuration(parameters) ?? 60,
): Record<string, unknown> {
  const editable = { ...parameters };
  delete editable.symbol;
  delete editable.execution_model;
  return { ...editable, duration };
}

export interface SignalMonitorInput extends Pick<
  BacktestInput,
  | 'version_id'
  | 'symbol'
  | 'duration'
  | 'parameters'
  | 'rules'
  | 'initial_cash'
  | 'calendar'
  | 'crypto'
  | 'execution_model'
  | 'option_execution'
  | 'point_cost'
> {
  simulation_engine?: 'builtin' | 'tqsdk';
  paper_account_id?: string;
  paper_account_name?: string;
  paper_trading_enabled?: boolean;
  /** Ignore executions observed before the most recent activation. */
  paper_trading_since?: number;
  tq_options?: BacktestInput['tq_options'];
  slippage_ticks?: number;
  participation_rate?: number;
  history_start?: number;
  /** Chart attachment is independent of the instrument used for calculation. */
  display_symbol?: string;
  display_engine?: Engine;
  warmup_days: number;
  events: { entry: boolean; exit: boolean };
}
export function monitorPaperEnabled(config: SignalMonitorInput) {
  return !!config.paper_account_id && config.paper_trading_enabled !== false;
}

export function monitorExecutionModel(
  config: Pick<
    SignalMonitorInput,
    'symbol' | 'execution_model' | 'option_execution'
  >,
) {
  if (config.option_execution) return 'actual_contract';
  return (
    config.execution_model ??
    (isIndexSymbol(config.symbol)
      ? 'points'
      : continuousFamily(config.symbol)
        ? 'continuous_price'
        : 'actual_contract')
  );
}
export function continuousPriceLabel(symbol: string) {
  return symbol.startsWith(NEAR_PREFIX) ? '近月价格模拟' : '主连价格模拟';
}

export const indexSymbolPattern = /^(SSE\.000|SZSE\.399)/;
export function isIndexSymbol(symbol: string) {
  return indexSymbolPattern.test(symbol);
}
export type MonitorFillSettings = Pick<
  BacktestInput,
  'participation_rate' | 'slippage_ticks'
>;
type FillConfig = Pick<
  SignalMonitorInput,
  | 'symbol'
  | 'execution_model'
  | 'simulation_engine'
  | 'option_execution'
  | keyof MonitorFillSettings
>;

export function usesVolumeParticipation(config: FillConfig) {
  return (
    config.simulation_engine !== 'tqsdk' &&
    monitorExecutionModel(config) !== 'points'
  );
}

export function monitorFillSettings(config: FillConfig): MonitorFillSettings {
  return {
    participation_rate: usesVolumeParticipation(config)
      ? (config.participation_rate ?? (config.option_execution ? 0.1 : 1))
      : 1,
    slippage_ticks: config.slippage_ticks ?? 0,
  };
}
export interface SignalMonitor {
  id: string;
  /** Stable chart attachment across recalculations with fresh monitor histories. */
  attachment_id?: string;
  strategy_id: string;
  version_number: number;
  version_name?: string;
  engine: Engine;
  config: SignalMonitorInput;
  enabled: boolean;
  notifications_enabled?: boolean;
  notifications?: StrategyNotifications;
  revision: number;
  updated_at: string;
  status: 'starting' | 'running' | 'paused' | 'error';
  message: string;
}
export interface StrategySignal {
  id: string;
  monitor_id: string;
  type: 'entry' | 'exit';
  side: 'long' | 'short' | 'unknown';
  symbol: string;
  time: number;
  reason: string;
  exit_note?: string;
  price: number | null;
  chart_symbol?: string;
  chart_price?: number | null;
  /** Source candle/tick time, distinct from delivery time. */
  chart_time?: number;
  pnl?: MarketSignalNotification['pnl'];
}

export interface StrategyRiskLevel extends Omit<RiskLevelRecord, 'event_id'> {
  chart_time?: number;
  chart_stop_loss: number | null;
  chart_take_profit: number | null;
}

export const signalPnlLabels = {
  realized: '净盈亏',
  estimate: '参考盈亏',
  override: '策略指定净盈亏',
} satisfies Record<NonNullable<StrategySignal['pnl']>['basis'], string>;
export interface SignalOverlay {
  updated_at: number | null;
  levels: StrategyRiskLevel[];
}
export interface MarketStrategyHint extends SignalMonitor {
  strategy_name: string;
  signals: StrategySignal[];
  overlay: SignalOverlay;
  trades?: TradeRecord[];
  trades_truncated?: boolean;
}
