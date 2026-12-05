import type { Engine } from '../shared.js';
import type { QuantConfig } from './config.js';

export type MarketSources = Pick<QuantConfig, 'engine'> &
  Partial<Pick<QuantConfig, 'binanceEnabled' | 'tqUser' | 'tqPassword'>>;

export function marketEngines(config: MarketSources): Engine[] {
  const engines = new Set<Engine>([config.engine]);
  if (config.tqUser && config.tqPassword) engines.add('tqsdk');
  if (config.binanceEnabled) engines.add('binance');
  return [...engines];
}

const equitySymbol = /^(SSE|SZSE|BSE)[.][0-9]{6}$/;

export function futuresEngine(config: MarketSources): Engine {
  return config.tqUser && config.tqPassword ? 'tqsdk' : config.engine;
}

export function marketEngine(config: MarketSources, symbol?: string): Engine {
  if (symbol?.startsWith('BINANCE.')) return 'binance';
  // Equity options also have SSE/SZSE prefixes, but use eight-digit codes.
  if (symbol && !equitySymbol.test(symbol)) return futuresEngine(config);
  return config.engine;
}

export function groupByEngine(config: MarketSources, symbols: string[]) {
  const groups = new Map<Engine, string[]>();
  for (const symbol of new Set(symbols)) {
    const engine = marketEngine(config, symbol);
    const group = groups.get(engine) ?? [];
    group.push(symbol);
    groups.set(engine, group);
  }
  return groups;
}

export async function readByEngine<T>(
  config: MarketSources,
  symbols: string[],
  read: (engine: Engine, symbols: string[]) => Promise<T[]>,
): Promise<T[]> {
  const groups = groupByEngine(config, symbols);
  return (
    await Promise.all([...groups].map(([engine, group]) => read(engine, group)))
  ).flat();
}

/** SQL counterpart of marketEngine for catalogs shared by overlapping providers. */
export function catalogEngineSql(config: MarketSources) {
  const domestic = futuresEngine(config);
  return `multiIf(startsWith(symbol, 'BINANCE.'), 'binance', match(symbol, '${equitySymbol.source}'), '${config.engine}', '${domestic}')`;
}
