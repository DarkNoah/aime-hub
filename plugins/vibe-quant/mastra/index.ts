import type { PluginContext } from '@app/plugin-sdk/server';
import { quantAgent } from './agents/quant-agent.js';
import { createPaperStrategyTools } from './tools/paper-strategies.js';
import { PaperOrderTool, PaperPositionsTool } from './tools/paper-trading.js';
import { createStrategyTools } from './tools/strategies.js';
import { createBacktestTools } from './tools/backtests.js';
import { createNewsTools } from './tools/news.js';
import { createFactorTools } from './tools/factors.js';
import {
  ChartIndicatorsTool,
  MarketChartImageTool,
} from './tools/market-chart.js';
import { MarketBarsTool } from './tools/market-bars.js';
import { SqlQueryTool } from './tools/sql-query.js';
import type { QuantDependencies } from './tools/context.js';

export function createQuantMastra(
  context: PluginContext,
  get: () => QuantDependencies,
) {
  return {
    agents: [quantAgent],
    tools: [
      new MarketBarsTool(context, get),
      new SqlQueryTool(context, get),
      new MarketChartImageTool(context, get),
      new ChartIndicatorsTool(context, get),
      ...createPaperStrategyTools(context, get),
      new PaperOrderTool(context, get),
      new PaperPositionsTool(context, get),
      ...createStrategyTools(context, get),
      ...createBacktestTools(context, get),
      ...createNewsTools(context, get),
      ...createFactorTools(context, get),
    ],
  };
}
