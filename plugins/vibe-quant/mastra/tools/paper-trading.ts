import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createTool, type ToolExecutionContext } from '@mastra/core/tools';
import { PluginTool, type PluginContext } from '@app/plugin-sdk/server';
import { z } from 'zod';
import { marketEngine } from '../../server/market-engines.js';
import {
  orderSchema,
  PaperQuoteUnavailable,
  TradeError,
  recordPaperOrder,
} from '../../server/paper-trading/orders.js';
import { paperMarks } from '../../server/paper-trading/marks.js';
import { readPaperPositions } from '../../server/paper-trading/positions.js';
import { quantToolContext, type QuantDependencies } from './context.js';

const inputSchema = z.object({
  group_id: z
    .string()
    .describe('指定的个人模拟交易账户 ID，可用 paper_strategy_list 查询'),
  action: z.enum(['buy', 'short', 'close']),
  leverage: z
    .number()
    .optional()
    .describe('USDT 永续开仓倍数，省略使用账户设置'),
  symbol: z
    .string()
    .optional()
    .describe('开仓标的完整代码，如 BINANCE.BTCUSDT 或 BINANCE.BTCUSDT-PERP'),
  entry_id: z
    .string()
    .optional()
    .describe('离场时填写 paper_positions 返回的持仓 entry_id'),
  quantity: z
    .number()
    .optional()
    .describe(
      '股票按股，国内合约按手，加密货币按基础币的小数数量。开仓必填，离场省略时平掉该持仓的全部剩余数量',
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
        title: '提交模拟交易委托',
        description:
          '国内账户支持股票、期货、期权。加密账户支持 Binance USDT 现货和 USDT 永续。buy 买入或开多，short 开空（永续或国内期货），均传 symbol 和 quantity。close 传 entry_id 和可选 quantity，省略数量全平。',
        inputSchema,
        execute: (input, execution) =>
          run(
            execution,
            async (
              { paperMarket, binanceSubscriptions },
              { userId },
              signal,
            ) => {
              const group = z.uuid().parse(input.group_id);
              const id =
                input.order_id === undefined
                  ? orderId(execution)
                  : z.uuid().parse(input.order_id);
              const close = input.action === 'close';
              if (
                close
                  ? input.symbol !== undefined || input.leverage !== undefined
                  : input.entry_id !== undefined
              )
                return {
                  error: 'INVALID_ARGUMENTS',
                  message: '开仓使用 symbol，离场使用 entry_id。',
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
                    side: input.action === 'short' ? 'short' : 'long',
                    leverage: input.leverage,
                    quantity: input.quantity,
                  });
              const submit = () =>
                context.database.transaction(async (tx) => {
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
              try {
                return {
                  group_id: group,
                  action: input.action,
                  fill: await submit(),
                };
              } catch (error) {
                if (
                  !(error instanceof PaperQuoteUnavailable) ||
                  !error.symbol.startsWith('BINANCE.') ||
                  !binanceSubscriptions
                )
                  throw error;
                // A chat order may be the first subscriber. Wait outside the account lock,
                // then revalidate the position, cash, quote and idempotency in one transaction.
                signal?.throwIfAborted();
                const session = 'agent-order:' + randomUUID();
                if (
                  !(await binanceSubscriptions.retain(userId, session, [
                    error.symbol,
                  ]))
                )
                  throw new TradeError('SUBSCRIPTION_LIMIT');
                try {
                  const deadline = Date.now() + 30_000;
                  while (Date.now() < deadline) {
                    signal?.throwIfAborted();
                    const [mark] = await paperMarks(
                      paperMarket.store,
                      'binance',
                      [error.symbol],
                    );
                    if (
                      mark &&
                      mark.validUntil > Date.now() / 1000 &&
                      (error.buy ? mark.buy : mark.sell) !== null
                    )
                      return {
                        group_id: group,
                        action: input.action,
                        fill: await submit(),
                      };
                    await delay(1000, undefined, { signal });
                  }
                  throw error;
                } finally {
                  // The collector lease also expires if storage is temporarily unavailable.
                  await binanceSubscriptions
                    .release(userId, session)
                    .catch(() => {});
                }
              }
            },
          ),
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
          '列出个人模拟账户当前全部持仓、持仓标识、剩余数量、成本均价、最新价及报价时间、浮动盈亏和收益率，汇总已实现盈亏、权益与可用资金。省略 group_id 使用模拟交易页选中的账户。金额单位见 currency（CNY 或 USDT），return_pct 为百分数，时间为 Unix 秒。行情缺失或早于开仓时，相应估值为 null。',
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
