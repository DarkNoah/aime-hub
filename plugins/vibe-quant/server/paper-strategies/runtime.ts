import { paperMaxLeverage } from '../../paper-trading.js';
import { getQuickJS } from 'quickjs-emscripten';
import { z } from 'zod';
import { symbolSchema } from '../symbols.js';
import { StrategyError } from '../strategies/schema.js';
import type { FeedBatch } from '../sdk/feed.js';

const specSchema = z.object({
  signalSymbol: symbolSchema,
  symbols: z.array(symbolSchema).max(100),
});
export type ScriptSpec = z.infer<typeof specSchema>;
const quantity = z.number().positive();
const outputSchema = z.object({
  state: z.record(z.string(), z.unknown()),
  actions: z
    .array(
      z.discriminatedUnion('type', [
        z.strictObject({
          type: z.literal('enter'),
          direction: z.enum(['long', 'short']),
          quantity,
          leverage: z.number().int().min(1).max(paperMaxLeverage).optional(),
        }),
        z.strictObject({
          type: z.literal('exit'),
          entryId: z.uuid(),
          quantity: quantity.optional(),
        }),
        z.strictObject({
          type: z.literal('trigger'),
          prompt: z.string().trim().min(1).max(4000),
        }),
      ]),
    )
    .max(16),
});
export type ScriptAction = z.infer<typeof outputSchema>['actions'][number];
export interface ScriptPosition {
  entryId: string;
  symbol: string;
  direction: 'long' | 'short';
  entryTime: number;
  entryPrice: number;
  leverage?: number;
  quantity: number;
}
export interface ScriptFrame {
  market: FeedBatch;
  state: Record<string, unknown>;
  positions: ScriptPosition[];
  lastOrders: unknown[];
  gap: boolean;
}

async function evaluate(source: string, frame?: ScriptFrame) {
  const engine = await getQuickJS();
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  const deadline = performance.now() + 100;
  runtime.setInterruptHandler(() => performance.now() >= deadline);
  const vm = runtime.newContext();
  try {
    const input = vm.newString(JSON.stringify(frame ?? null));
    vm.setProp(vm.global, '__frame', input);
    input.dispose();
    const result = vm.unwrapResult(
      vm.evalCode(
        `(() => {
      "use strict";
      const frame = JSON.parse(__frame);
      const state = frame?.state ?? {}, positions = frame?.positions ?? [], lastOrders = frame?.lastOrders ?? [];
      const actions = [];
      function enter(direction, quantity = 1, leverage) { actions.push({ type: 'enter', direction, quantity, leverage }); }
      function exit(entryId, quantity) { actions.push({ type: 'exit', entryId, quantity }); }
      function triggerAgent(prompt) { actions.push({ type: 'trigger', prompt }); }
      ${source}
      if (typeof onMarket !== 'function') throw Error('请定义同步函数 onMarket(market)');
      if (!frame) return JSON.stringify({ signalSymbol, symbols: typeof symbols === 'undefined' ? [] : symbols });
      if (onMarket({...frame.market, gap: frame.gap})?.then) throw Error('onMarket 必须同步执行');
      return JSON.stringify({state, actions});
    })()`,
        'paper-strategy.js',
        { type: 'global' },
      ),
    );
    try {
      if (vm.typeof(result) !== 'string') throw Error('无效脚本输出');
      const json = vm.getString(result);
      if (Buffer.byteLength(json) > 128 * 1024)
        throw Error('策略状态超过 128 KiB');
      return JSON.parse(json) as unknown;
    } finally {
      result.dispose();
    }
  } catch (error) {
    throw new StrategyError(
      'PAPER_SCRIPT_ERROR · ' +
        (error instanceof Error ? error.message.slice(0, 250) : '脚本执行失败'),
    );
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

export async function inspectScript(source: string): Promise<ScriptSpec> {
  return specSchema.parse(await evaluate(source));
}
export async function runScript(source: string, frame: ScriptFrame) {
  return outputSchema.parse(await evaluate(source, frame));
}
