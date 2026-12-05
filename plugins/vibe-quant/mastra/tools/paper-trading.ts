import { createHash, randomUUID } from 'node:crypto';
import { createTool, type ToolExecutionContext } from '@mastra/core/tools';
import { PluginTool, type PluginContext } from '@app/plugin-sdk/server';
import { z } from 'zod';
import { marketEngine } from '../../server/market-engines.js';
import {
  orderSchema,
  recordPaperOrder,
} from '../../server/paper-trading/orders.js';
import { readPaperPositions } from '../../server/paper-trading/positions.js';
import { quantToolContext, type QuantDependencies } from './context.js';

const inputSchema = z.object({
  group_id: z
    .string()
    .describe('指定的个人模拟交易账户 ID，可用 paper_strategy_list 查询'),
  action: z.enum(['buy', 'close']),
  symbol: z.string().optional().describe('买入时填写实际股票或合约的完整代码'),
  entry_id: z
    .string()
    .optional()
    .describe('离场时填写 paper_positions 返回的持仓 entry_id'),
  quantity: z
    .number()
    .optional()
    .describe(
      '股票按股，合约按手。买入必填，离场省略时平掉该持仓的全部剩余数量',
    ),
  order_id: z
    .string()
    .optional()
    .describe('可选的委托 UUID，重试同一笔委托时复用'),
});

// Replayed tool calls must resolve to the same PostgreSQL fill UUID.
function orderId(execution?: ToolExecutionContext) {
  const agent = execution?.agent;
  if (!agent?.toolCallId) return randomUUID();
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        execution?.requestContext?.get('chatThreadId') ?? agent.threadId,
        agent.messages.filter((message) => message.role === 'user').at(-1)?.id,
        agent.toolCallId,
      ]),
    )
    .digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export class PaperOrderTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    super(
      createTool({
        id: 'plugin_vibe_quant_paper_order',
        title: '立即模拟买入或离场',
        description:
          '在指定的个人模拟账户按当前可成交报价买入股票、期货多头或期权，或对指定多头、空头持仓全部或部分离场。buy 传 symbol 和 quantity，close 传 entry_id 和可选 quantity。成功返回成交记录。',
        inputSchema,
        execute: (input, execution) =>
          run(execution, async ({ paperMarket }, { userId }, signal) => {
            const group = z.uuid().parse(input.group_id);
            const id =
              input.order_id === undefined
                ? orderId(execution)
                : z.uuid().parse(input.order_id);
            const close = input.action === 'close';
            if (
              close ? input.symbol !== undefined : input.entry_id !== undefined
            )
              return {
                error: 'INVALID_ARGUMENTS',
                message: '买入使用 symbol，离场使用 entry_id。',
              };
            const order = close
              ? {
                  id,
                  entryId: z.uuid().parse(input.entry_id),
                  quantity: orderSchema.shape.quantity
                    .optional()
                    .parse(input.quantity),
                }
              : orderSchema.parse({
                  id,
                  engine: marketEngine(
                    paperMarket.config,
                    input.symbol?.trim(),
                  ),
                  symbol: input.symbol?.trim(),
                  side: 'long',
                  quantity: input.quantity,
                });
            const fill = await context.database.transaction(async (tx) => {
              signal?.throwIfAborted();
              const recorded = await recordPaperOrder(
                tx,
                paperMarket,
                userId,
                group,
                order,
              );
              signal?.throwIfAborted();
              return recorded;
            });
            return { group_id: group, action: input.action, fill };
          }),
      }),
    );
  }
}

export class PaperPositionsTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    super(
      createTool({
        id: 'plugin_vibe_quant_paper_positions',
        title: '查询模拟持仓与盈亏',
        description:
          '列出个人模拟账户当前全部持仓、持仓标识、剩余数量、成本均价、最新价及报价时间、浮动盈亏和收益率，汇总已实现盈亏、权益与可用资金。省略 group_id 使用模拟交易页选中的账户。金额单位为元，return_pct 为百分数，时间为 Unix 秒。行情缺失或早于开仓时，相应估值为 null。',
        inputSchema: z.object({ group_id: z.string().optional() }),
        execute: (input, execution) =>
          run(execution, ({ paperMarket }, { userId }, signal) =>
            readPaperPositions(
              context.database,
              paperMarket.store,
              userId,
              z.uuid().optional().parse(input.group_id),
              signal,
            ),
          ),
      }),
    );
  }
}
