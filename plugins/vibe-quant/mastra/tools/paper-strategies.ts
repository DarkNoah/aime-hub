import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { PluginTool, type PluginContext } from '@app/plugin-sdk/server';
import { z } from 'zod';
import { quantToolContext, type QuantDependencies } from './context.js';
import { StrategyError } from '../../server/strategies/schema.js';

class PaperTool extends PluginTool {}
export function createPaperStrategyTools(
  context: PluginContext,
  get: () => QuantDependencies,
) {
  const run = quantToolContext(context, get);
  function service(deps: QuantDependencies) {
    if (!deps.paper)
      throw new StrategyError('PAPER_STRATEGIES_UNAVAILABLE', 503);
    return deps.paper;
  }
  return [
    new PaperTool(
      createTool({
        id: 'plugin_vibe_quant_paper_strategy_guide',
        title: '临时模拟策略脚本指南',
        description:
          '编写或修改实时临时脚本前读取。包含监听行情、国内期权智能选约、Binance 现货和 USDT 永续下单、持仓风控及触发原会话的接口与例子。',
        inputSchema: z.object({}),
        execute: (_, execution) =>
          run(execution, async (_deps, _actor, signal) => {
            const root = context.runtime.paths.pluginRoot;
            const options = { encoding: 'utf8' as const, signal };
            const [guide, source] = await Promise.all([
              readFile(join(root, 'sdk/PAPER-SCRIPTS.md'), options),
              readFile(join(root, 'sdk/templates/intraday-paper.js'), options),
            ]);
            return { guide, template: { source } };
          }),
      }),
    ),
    new PaperTool(
      createTool({
        id: 'plugin_vibe_quant_paper_strategy_list',
        title: '查询模拟交易账户与临时策略',
        description:
          '列出当前用户的模拟交易账户和已注册策略。group_id 筛选账户，include_stopped 包含历史。传 strategy_id 读取单个策略的完整源码、状态、持仓与最新缓存报价。',
        inputSchema: z.object({
          group_id: z.string().optional(),
          strategy_id: z.string().optional(),
          include_stopped: z.boolean().optional(),
        }),
        execute: (input, execution) =>
          run(execution, async (deps, { userId }) => {
            const paper = service(deps);
            if (input.strategy_id)
              return {
                strategy: await paper.detail(userId, input.strategy_id),
              };
            const [groups, strategies] = await Promise.all([
              paper.groups(userId),
              paper.list(userId, input.group_id, input.include_stopped),
            ]);
            return {
              groups: groups.map((g) =>
                g.settings.execution === 'binance-demo'
                  ? {
                      ...g,
                      settings: {
                        accountType: 'crypto',
                        execution: 'binance-demo',
                        leverage: g.settings.leverage,
                      },
                      wallet_tool: 'paper_positions',
                    }
                  : g,
              ),
              strategies,
            };
          }),
      }),
    ),
    new PaperTool(
      createTool({
        id: 'plugin_vibe_quant_paper_strategy_create',
        title: '注册临时模拟策略',
        description:
          '在指定的个人模拟交易账户注册实时 JavaScript 脚本，自动绑定创建线程。每笔入场或离场成交都会在该线程触发 Agent。先读 paper_strategy_guide。指定带时区的开始时间可提前部署，结束时间可跨日。修改须先停止原 ID，再以相同账户与名称注册。',
        inputSchema: z.object({
          group_id: z.string(),
          name: z.string(),
          description: z.string(),
          source: z.string(),
          starts_at: z.string().optional(),
          ends_at: z.string().optional(),
        }),
        execute: (input, execution) =>
          run(execution, async (deps, { userId }, signal) => {
            const threadId = execution?.requestContext?.get('chatThreadId');
            if (
              typeof threadId !== 'string' ||
              !threadId ||
              !context.triggerThread
            )
              throw new StrategyError('PAPER_CREATION_THREAD_REQUIRED');
            return service(deps).create(userId, threadId, input, signal);
          }),
      }),
    ),
    new PaperTool(
      createTool({
        id: 'plugin_vibe_quant_paper_strategy_stop',
        title: '立即停止临时模拟策略',
        description:
          '立即停止该注册 ID 接收行情和下新委托，取消待发的自定义提醒。已成交的回报继续投递。已有持仓可手动离场，或由同账户同名的新脚本接管。',
        inputSchema: z.object({ strategy_id: z.string() }),
        execute: (input, execution) =>
          run(execution, async (deps, { userId }, signal) =>
            service(deps).stop(userId, input.strategy_id, signal),
          ),
      }),
    ),
  ];
}
