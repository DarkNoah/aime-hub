import { marketEngine, marketEngines } from '../../server/market-engines.js';
import { strategyVersionName } from '../../strategy-version.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { PluginTool, type PluginContext } from '@app/plugin-sdk/server';
import {
  strategySchema,
  StrategyError,
} from '../../server/strategies/schema.js';
import { quantToolContext, type QuantDependencies } from './context.js';

const id = z.string().describe('工具返回的策略 ID');
const parameters = z.record(z.string(), z.unknown());

export class StrategyGuideTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    const tool = createTool({
      id: 'plugin_vibe_quant_strategy_guide',
      title: '策略编写指南',
      description:
        '读取当前 quant_sdk 文档、完整回调签名、持仓与成交接口、空白 Python 模板和回测权限。编写或修改策略前先调用；ctx.position(symbol) 返回整数净持仓，on_stop 必须接收 self、ctx、reason。',
      inputSchema: z.object({}),
      execute: (_input, execution) =>
        run(execution, async (_deps, actor, signal) => {
          const root = context.runtime.paths.pluginRoot;
          const [reference, source] = await Promise.all([
            readFile(join(root, 'sdk/README.md'), { encoding: 'utf8', signal }),
            readFile(join(root, 'sdk/templates/strategy.py'), {
              encoding: 'utf8',
              signal,
            }),
          ]);
          return {
            can_run: actor.isAdmin,
            runtime: 'plugin-venv',
            callbacks: {
              signatures: [
                'on_start(self, ctx)',
                'on_ready(self, ctx)',
                'on_bar(self, ctx, bar)',
                'on_quote(self, ctx, quote)',
                'on_roll(self, ctx, event, previous_contract)',
                'on_order(self, ctx, order)',
                'on_fill(self, ctx, fill)',
                'on_stop(self, ctx, reason)',
              ],
              rules:
                '所有回调均为同步实例方法，可只实现需要的回调，其余继承 Strategy 的空实现。重写时按上述签名接收 runtime 传入的全部位置参数；即使参数未使用也不能省略。',
              on_fill:
                'fill 为字典，offset 为 open 或 close。普通委托的 symbol、price、quantity 对应实际标的、成交价和有符号成交数量。智能选约时这三个字段对应开仓请求的标的、标的参考价和策略方向数量，实际期权成交见 execution_symbol、execution_price、execution_quantity。按成交维护 ctx.state 中的成本。',
              on_stop:
                'runtime 调用 strategy.on_stop(ctx, reason)，self 由 Python 自动传入。必须写 def on_stop(self, ctx, reason):，不能写 def on_stop(self, ctx):。reason 为结束原因字符串：正常结束通常为 succeeded，取消时为用户中止了操作，失败时为错误信息。结束阶段没有活动行情事件，不能调用 ctx.emit、ctx.orders.target_position 或 ctx.set_risk_levels；诊断信息用 ctx.log(message, **fields)，例如 ctx.log("research_diagnostics", reason=reason)。无需清理逻辑时可省略整个 on_stop 方法。',
            },
            context_api: {
              position:
                'ctx.position(symbol) -> int，返回有符号净持仓：正数为多仓、负数为空仓、0 为无持仓。股票单位为股，期货为手，点数模式为 -1/0/1。内置和天勤回测均遵守此接口；它不是 Position 对象或字典，也不是 None，不存在 quantity、qty、net_quantity、average_price、avg_price、entry_price 等字段。直接使用 quantity = ctx.position(symbol)。',
              entry_price:
                'SDK 当前没有公开的持仓均价读取接口。单次单单位开仓可在 on_fill 中用 fill.get("execution_price", fill["price"]) 记录实际成交价，平仓后清除。加仓和部分成交须按实际成交数量维护台账。',
              log: 'ctx.log(message, **fields) 写入结果 logs，可在 on_start/on_stop 中记录诊断；ctx.emit 仅能在非预热的活动事件回调中使用，结束时即使报 Signals cannot be emitted during warm-up，也应改用 ctx.log。',
            },
            reference,
            template: {
              source,
              parameters: {},
            },
            workflow:
              'create/update → publish → backtest_start（默认前台阻塞；显式传 _background: { enabled: true } 时走 Mastra 原生后台，不持续轮询或重复提交）→ 完成后自动返回策略指标并向用户汇报。backtest_optimize 使用相同的前台/后台规则，成功调优并创建新版本后自动在原完整区间执行普通回测，保存历史记录；等待该回测结束后返回最佳训练指标、最佳参数、验证指标、新版本 ID，以及 backtest.run_id 和 backtest.result.metrics，无需再次调用 backtest_start。后续按需 backtest_status/result 查看状态和明细，取消用聊天后台任务卡片或 backtest_cancel。策略及回测在同一数据库内共享，已发布版本不可变。',
            backtest: {
              engines: {
                builtin: '默认；已保存历史快照与内置 PaperBroker。',
                tqsdk:
                  'backtest_engine=tqsdk；TqBacktest 历史行情 + TqSim 本地账户。仅支持单个期货实际合约；可输入已到期合约。rules 与 participation_rate 不适用；tq_options.commission_per_lot / margin_per_lot 为每手金额覆盖，省略使用 TqSim 默认。需要插件配置天勤账号；暂不支持主连、点数、调优、自定义日历或其他基准标的。',
              },
              durations: [60, 180, 300, 900, 1800, 3600, 86400],
              time: 'start/end 为 UTC epoch 秒；单次区间不超过十年，仅回测已有历史数据。',
              rules:
                '内置资金回测 rules 必填：multiplier、margin_rate、lot_size、t_plus_one、fees（per_unit/rate/minimum/close_today_per_unit/close_today_rate/sell_tax_rate）。fees.mode 可选 fixed、rate、combined（省略时沿用）。最低费用和卖出税费始终生效。所有费率用小数；平今字段可为 null。天勤引擎使用 tq_options 与原生合约信息；不适用 rules。',
              data: '内置引擎使用已采集数据，主连需要历史映射和实际合约 K 线。智能选约使用内置引擎和归档期权行情。天勤引擎直接获取供应商历史数据并保存快照，支持实际期货合约，撮合和保护单按回放报价执行。',
            },
          };
        }),
    });
    super(tool);
  }
}

export class InstrumentSearchTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    const tool = createTool({
      id: 'plugin_vibe_quant_instrument_search',
      title: '查找量化标的',
      description:
        '搜索已启用行情引擎的标的目录；symbol 可精确读取含过期合约的元数据。返回值不包含完整手续费或保证金规则。',
      inputSchema: z.object({
        query: z.string().default(''),
        symbol: z.string().optional(),
      }),
      execute: (input, execution) =>
        run(execution, async ({ state, config }) => {
          const engines = marketEngines(config);
          const rows = input.symbol
            ? [
                await state.instrument(
                  marketEngine(config, input.symbol),
                  input.symbol,
                ),
              ].filter((item) => item != null)
            : await state.search(engines, input.query, 'all');
          const instruments = rows.map((item) => ({
            ...item,
            engine: marketEngine(config, item.symbol),
          }));
          const matched = new Set(instruments.map((item) => item.engine));
          return {
            engine: input.symbol
              ? marketEngine(config, input.symbol)
              : matched.size === 1
                ? instruments[0].engine
                : engines.length === 1
                  ? engines[0]
                  : null,
            engines,
            instruments,
          };
        }),
    });
    super(tool);
  }
}

export class StrategyListTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    const tool = createTool({
      id: 'plugin_vibe_quant_strategy_list',
      title: '查询策略列表',
      description:
        '查询共享策略摘要（含 ID、revision、启用状态、版本数），可按名称或描述筛选。',
      inputSchema: z.object({
        query: z.string().default(''),
        offset: z.number().default(0),
      }),
      execute: (input, execution) =>
        run(execution, async ({ records }, actor) => {
          const query = input.query.trim().toLocaleLowerCase();
          const items = (await records.list(actor.userId)).filter((item) =>
            `${item.name}\n${item.description}`
              .toLocaleLowerCase()
              .includes(query),
          );
          const offset = Math.max(0, Math.floor(input.offset));
          const next = offset + 50;
          return {
            strategies: items.slice(offset, next),
            total: items.length,
            next_offset: next < items.length ? next : null,
          };
        }),
    });
    super(tool);
  }
}

export class StrategyReadTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    const tool = createTool({
      id: 'plugin_vibe_quant_strategy_read',
      title: '读取策略',
      description:
        '读取共享策略的草稿源码、参数及 revision；可附带 version_id 读取指定不可变版本。更新前必须读取。',
      inputSchema: z.object({
        strategy_id: id,
        version_id: z.string().optional(),
      }),
      execute: (input, execution) =>
        run(execution, async ({ records }, actor, signal) => {
          const strategy = await records.detail(
            actor.userId,
            input.strategy_id,
          );
          signal?.throwIfAborted();
          const version = input.version_id
            ? await records.version(actor.userId, input.version_id)
            : undefined;
          if (version && version.strategy_id !== strategy.id)
            throw new StrategyError('VERSION_NOT_FOUND', 404);
          return { strategy, ...(version ? { version } : {}) };
        }),
    });
    super(tool);
  }
}

export class StrategyCreateTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    const tool = createTool({
      id: 'plugin_vibe_quant_strategy_create',
      title: '创建策略草稿',
      description:
        '创建 Python 策略草稿。只需 name 和完整 source，parameters 可选；自动识别 Strategy 子类，保存不执行代码。',
      inputSchema: z.object({
        name: z.string(),
        source: z.string().describe('完整 Python 策略源码'),
        parameters: parameters.default({}),
        description: z.string().default(''),
        enabled: z.boolean().default(true),
      }),
      execute: (input, execution) =>
        run(execution, async ({ records }, actor) => ({
          strategy: await records.save(
            actor.userId,
            strategySchema.parse({
              name: input.name,
              description: input.description,
              enabled: input.enabled,
              draft: { source: input.source, parameters: input.parameters },
            }),
          ),
        })),
    });
    super(tool);
  }
}

export class StrategyUpdateTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    const tool = createTool({
      id: 'plugin_vibe_quant_strategy_update',
      title: '更新策略草稿',
      description:
        '按读取到的 revision 更新策略，只传要改的字段。source 是完整源码，parameters 整体替换；enabled 控制新回测。冲突时重新读取。',
      inputSchema: z.object({
        strategy_id: id,
        revision: z.number(),
        name: z.string().optional(),
        description: z.string().optional(),
        enabled: z.boolean().optional(),
        source: z.string().optional(),
        parameters: parameters.optional(),
      }),
      execute: (input, execution) =>
        run(execution, async ({ records }, actor, signal) => {
          const current = await records.detail(actor.userId, input.strategy_id);
          if (current.revision !== input.revision)
            throw new StrategyError('STRATEGY_CONFLICT', 409);
          const value = strategySchema.parse({
            name: input.name ?? current.name,
            description: input.description ?? current.description,
            enabled: input.enabled ?? current.enabled,
            draft: {
              source: input.source ?? current.draft.source,
              parameters: input.parameters ?? current.draft.parameters,
            },
          });
          signal?.throwIfAborted();
          return {
            strategy: await records.save(
              actor.userId,
              value,
              current.id,
              input.revision,
            ),
          };
        }),
    });
    super(tool);
  }
}

export class StrategyVersionsTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    const tool = createTool({
      id: 'plugin_vibe_quant_strategy_versions',
      title: '查询策略版本',
      description:
        '列出策略的不可变版本摘要和参数；需要源码时用 strategy_read 指定 version_id。',
      inputSchema: z.object({ strategy_id: id }),
      execute: (input, execution) =>
        run(execution, async ({ records }, actor) => ({
          versions: (
            await records.versions(actor.userId, input.strategy_id)
          ).map((version) => ({
            id: version.id,
            strategy_id: version.strategy_id,
            number: version.number,
            name: strategyVersionName(version),
            optimization: version.optimization,
            source_hash: version.source_hash,
            parameters: version.parameters,
            note: version.note,
            created_at: version.created_at,
          })),
        })),
    });
    super(tool);
  }
}

export class StrategyPublishTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    const tool = createTool({
      id: 'plugin_vibe_quant_strategy_publish',
      title: '保存策略版本',
      description:
        '将给定 revision 的草稿保存为不可变回测版本，返回新 revision 和 version_id。保存版本不会执行脚本或启动实盘。',
      inputSchema: z.object({
        strategy_id: id,
        revision: z.number(),
        note: z.string().default(''),
      }),
      execute: (input, execution) =>
        run(execution, ({ records }, actor) => {
          if (!Number.isInteger(input.revision) || input.revision <= 0)
            throw new StrategyError('请先读取有效的 revision');
          if (input.note.length > 2000)
            throw new StrategyError('版本备注最多 2000 字符');
          return records.publish(
            actor.userId,
            input.strategy_id,
            input.revision,
            input.note,
          );
        }),
    });
    super(tool);
  }
}

export function createStrategyTools(
  context: PluginContext,
  get: () => QuantDependencies,
) {
  return [
    new StrategyGuideTool(context, get),
    new InstrumentSearchTool(context, get),
    new StrategyListTool(context, get),
    new StrategyReadTool(context, get),
    new StrategyCreateTool(context, get),
    new StrategyUpdateTool(context, get),
    new StrategyVersionsTool(context, get),
    new StrategyPublishTool(context, get),
  ];
}
