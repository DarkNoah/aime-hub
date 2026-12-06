export interface FactorDraft {
  name: string;
  description: string;
  enabled: boolean;
  source: string;
  parameters: Record<string, unknown>;
  group_id?: string;
}

export interface FactorGroup {
  id: string;
  name: string;
  parent_id: string | null;
  builtin: boolean;
}

export interface FactorGroups {
  revision: number;
  groups: FactorGroup[];
}

export interface BuiltinFactorInfo {
  family: string;
  key: string;
  formula: string;
  expression: string;
  fields: string[];
  lookback: number;
  cross_sectional: boolean;
  recursive: boolean;
  notes: string[];
  reference: string;
}

export interface FactorVersion {
  id: string;
  factor_id: string;
  number: number;
  source: string;
  source_hash: string;
  parameters: Record<string, unknown>;
  note: string;
  created_at: string;
}

export interface FactorSummary {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  revision: number;
  version_count: number;
  updated_at: string;
  group_id?: string;
  builtin?: Pick<
    BuiltinFactorInfo,
    'family' | 'key' | 'fields' | 'cross_sectional'
  >;
}

export interface FactorDetail extends FactorSummary {
  source: string;
  parameters: Record<string, unknown>;
  versions: FactorVersion[];
  builtin?: BuiltinFactorInfo;
}

export const factorPeriods = [
  [60, '1 分钟'],
  [180, '3 分钟'],
  [300, '5 分钟'],
  [900, '15 分钟'],
  [1800, '30 分钟'],
  [3600, '1 小时'],
  [86400, '日线'],
] as const;
export const factorMarkets = {
  futures: '国内期货',
  spot: '币安现货',
  perpetual: '币安永续',
};
export type FactorMarket = keyof typeof factorMarkets;
export function factorMarket(symbol = ''): FactorMarket {
  return symbol.startsWith('BINANCE.')
    ? symbol.endsWith('-PERP')
      ? 'perpetual'
      : 'spot'
    : 'futures';
}
export function factorRequirements(
  fields: string[],
  market: FactorMarket,
  duration = 86400,
) {
  const supported = ['open', 'high', 'low', 'close', 'volume', 'amount'];
  if (market !== 'futures') supported.push('vwap', 'taker_buy');
  if (market === 'perpetual') {
    supported.push('funding_rate', 'spot_close');
    if (duration >= 300) supported.push('open_interest');
  }
  return fields.filter((field) => !supported.includes(field));
}

export interface FactorAnalysisInput {
  duration?: number;
  market?: FactorMarket;
  version_id: string | null;
  symbols: string[];
  start: string;
  end: string;
  holding_days: number;
  groups: number;
  direction: 1 | -1;
}

export interface FactorMetrics {
  total_return: number;
  annual_return: number | null;
  volatility: number | null;
  sharpe: number | null;
  max_drawdown: number;
}

export interface FactorReport {
  metrics: {
    ic_mean: number | null;
    rank_ic_mean: number | null;
    ic_std: number | null;
    ic_ir: number | null;
    rank_ic_ir: number | null;
    t_stat: number | null;
    positive_ic_ratio: number | null;
    negative_ic_ratio: number | null;
    monotonicity: number | null;
    observations: number;
    periods: number;
  };
  groups: (FactorMetrics & { name: string; turnover: number | null })[];
  curve: { time: number; values: number[] }[];
  ic: { time: number; ic: number | null; rank_ic: number | null }[];
  decay: { days: number; ic: number | null; rank_ic: number | null }[];
  latest: { symbol: string; day: string; value: number }[];
  coverage: {
    symbol: string;
    bars: number;
    values: number;
    first: string;
    last: string;
  }[];
  warnings: string[];
  methodology: string[];
}

export interface FactorAnalysis {
  id: string;
  factor_id: string;
  created_at: string;
  finished_at: string | null;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  message: string;
  config: FactorAnalysisInput;
  source_hash: string;
  source: string;
  parameters: Record<string, unknown>;
  report: FactorReport | null;
}

export type FactorAnalysisSummary = Omit<FactorAnalysis, 'source' | 'report'>;
