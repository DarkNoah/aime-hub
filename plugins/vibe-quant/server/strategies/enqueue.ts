import { marketEngine } from '../market-engines.js';
import { resolveTqOptions } from '../tq-options.js';
import type { BacktestInput } from '../../strategy-types.js';
import type { QuantConfig } from '../config.js';
import type { StateStore } from '../state-store.js';
import type { StrategyStore } from './store.js';
import { StrategyError, parseBacktestConfig } from './schema.js';

/** Shared by HTTP and Agent tools: submitting Python always requires an administrator. */
export async function enqueueBacktest(
  records: Pick<StrategyStore, 'enqueue' | 'cancel'>,
  market: {
    config: QuantConfig;
    state: Pick<StateStore, 'instrument'>;
    wake: () => void;
  },
  actor: { userId: string; isAdmin: boolean },
  strategyId: string,
  input: BacktestInput,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (!actor.isAdmin)
    throw new StrategyError('SCRIPT_EXECUTION_ADMIN_REQUIRED', 403);
  const config = parseBacktestConfig(input);
  const engine = marketEngine(market.config, config.symbol);
  const native = config.backtest_engine === 'tqsdk';
  if (native) {
    const resolved = resolveTqOptions(market.config, config.tq_options);
    if (Object.keys(resolved).length) config.tq_options = resolved;
  }
  if (native && (!market.config.tqUser || !market.config.tqPassword))
    throw new StrategyError('TQ_AUTH_REQUIRED');
  // Expired futures need not exist in the current market catalog. TqApi validates
  // the concrete contract against historical metadata when the job starts.
  const item = native
    ? null
    : await market.state.instrument(engine, config.symbol);
  signal?.throwIfAborted();
  if (
    !native &&
    (!item ||
      item.kind === 'option' ||
      (item.kind === 'crypto' && !item.cryptoRules) ||
      (config.execution_model === 'continuous_price' &&
        item.kind !== 'continuous'))
  )
    throw new StrategyError('UNSUPPORTED_INSTRUMENT', 400);
  if (item?.kind === 'stock') {
    config.rules.multiplier = 1;
    config.rules.margin_rate = 1;
  }
  const run = await records.enqueue(
    actor.userId,
    strategyId,
    config,
    native ? 'tqsdk' : engine,
  );
  // A database insert may finish after the tool stopped waiting. Cancel that queued job too.
  if (signal?.aborted) {
    await records.cancel(actor.userId, run.id);
    signal.throwIfAborted();
  }
  market.wake();
  return run;
}
