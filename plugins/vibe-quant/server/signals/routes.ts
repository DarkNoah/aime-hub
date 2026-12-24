import { marketEngine, marketEngines } from '../market-engines.js';
import { strategyVersionName } from '../../strategy-version.js';
import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { z } from 'zod';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import type { StrategyStore } from '../strategies/store.js';
import { backtestSchema, StrategyError } from '../strategies/schema.js';
import type { StateStore } from '../state-store.js';
import type { QuantConfig } from '../config.js';
import {
  strategyNotificationsSchema,
  strategyNotifications,
} from '../../strategy-notifications.js';
import { continuousFamily, NEAR_PREFIX } from '../../shared.js';
import { supports } from '../symbols.js';
import type { MonitorStore } from './store.js';
import type { PaperStrategyStore } from '../paper-strategies/store.js';
import { matchesPaperAccount, paperTradable } from '../../paper-trading.js';
import {
  isIndexSymbol,
  monitorPaperEnabled,
  monitorParameters,
  monitorExecutionModel,
  monitorFillSettings,
  usesVolumeParticipation,
  strategyHintDuration,
} from '../../signal-types.js';
import {
  normalizeOptionParameters,
  cryptoTradingRules,
  POINT_BACKTEST_RULES,
} from '../../strategy-types.js';

import { hasOptionProduct } from '../strategies/option-chain.js';
import { actualFuture, resolveTqOptions } from '../tq-options.js';
import { readMarketPositionMonths, readMarketPositions } from './positions.js';
import type { MarketPositionsPage } from '../../market-positions.js';

const shape = backtestSchema.shape;
const overridesSchema = z.record(z.string(), z.json()).optional();
export const monitorSchema = z.object({
  paper_account_id: z.uuid().optional(),
  simulation_engine: z.enum(['builtin', 'tqsdk']).optional(),
  display_symbol: shape.symbol.optional(),
  crypto: shape.crypto,
  display_engine: z.enum(['tqsdk', 'tushare', 'tdx', 'binance']).optional(),
  tq_options: shape.tq_options,
  slippage_ticks: shape.slippage_ticks.optional(),
  participation_rate: shape.participation_rate.optional(),
  history_start: shape.start.optional(),
  version_id: shape.version_id,
  symbol: shape.symbol,
  duration: shape.duration,
  parameters: shape.parameters,
  rules: shape.rules,
  initial_cash: shape.initial_cash,
  calendar: shape.calendar,
  execution_model: shape.execution_model,
  point_cost: shape.point_cost,
  option_execution: shape.option_execution,
  notifications: strategyNotificationsSchema.optional(),
  notifications_enabled: z.boolean().optional(),
  warmup_days: z.number().int().min(1).max(90).default(7),
  events: z
    .object({ entry: z.boolean(), exit: z.boolean() })
    .default({ entry: true, exit: true }),
});
// Legacy callers can still submit a full config with a separate explicit duration.
const createMonitorSchema = monitorSchema.extend({
  // Callers may omit the version to use the current primary version.
  version_id: shape.version_id.optional(),
  duration: shape.duration.optional(),
  parameters: shape.parameters.optional(),
  parameter_overrides: overridesSchema,
  rules: shape.rules.optional(),
  initial_cash: shape.initial_cash.optional(),
});

function resolveMonitorParameters(
  defaults: Record<string, unknown>,
  overrides: Record<string, unknown>,
) {
  const duration = Object.hasOwn(overrides, 'duration')
    ? strategyHintDuration(overrides)
    : (strategyHintDuration(defaults) ?? 60);
  if (!duration) throw new StrategyError('INVALID_MONITOR_DURATION');
  if (
    Object.hasOwn(overrides, 'symbol') ||
    Object.hasOwn(overrides, 'execution_model')
  )
    throw new StrategyError('MONITOR_RESERVED_PARAMETER');
  return {
    parameters: { ...defaults, ...overrides, duration },
    duration,
  };
}
export function signalRoutes(
  get: () => {
    records: StrategyStore;
    monitors: MonitorStore;
    paper?: Pick<PaperStrategyStore, 'groups'>;
    state: StateStore;
    config: QuantConfig;
    wake: () => void;
  },
) {
  const api = new Hono<PluginHttpEnv>();
  async function paperBinding(owner: string, id: string, crypto: boolean) {
    const accounts = await get().paper?.groups(owner);
    const account = accounts?.find((item) => item.id === id);
    if (!account) throw new StrategyError('PAPER_GROUP_MISSING', 404);
    if (!matchesPaperAccount(account, crypto))
      throw new StrategyError('PAPER_ACCOUNT_TYPE_MISMATCH');
    return {
      paper_account_id: account.id,
      paper_account_name: account.name,
      paper_trading_enabled: true,
      paper_trading_since: Date.now() / 1000,
    };
  }
  api.onError((error, c) =>
    error instanceof StrategyError
      ? c.json({ code: error.code }, error.status)
      : c.json({ code: 'STRATEGY_SERVICE_UNAVAILABLE' }, 503),
  );
  const editable = async (id: string) => {
    const row = await get().records.storedStrategy(id);
    if ((row.status ?? 'active') !== 'active')
      throw new StrategyError(
        row.status === 'deleted' ? 'STRATEGY_DELETED' : 'STRATEGY_ARCHIVED',
        409,
      );
    if (!row.enabled) throw new StrategyError('STRATEGY_DISABLED', 409);
    return row;
  };
  api.get('/simulation-defaults', (c) =>
    c.json(resolveTqOptions(get().config)),
  );
  api.get('/monitors/positions', async (c) => {
    const { monitors, records, config } = get();
    const available = (await monitors.list(c.get('userId'))).filter(
      (row) =>
        !row.deleted &&
        marketEngines(config).includes(row.config.display_engine ?? row.engine),
    );
    const selected = new Set(c.req.queries('strategy') ?? []);
    const rows = selected.size
      ? available.filter((row) => selected.has(row.strategy_id))
      : available;
    const [positions, monthly, views, strategyNames] = await Promise.all([
      readMarketPositions(
        monitors.history,
        rows.map((row) => row.id),
        c.req.query('before'),
      ),
      readMarketPositionMonths(monitors.history, rows),
      Promise.all(rows.map((row) => monitors.view(row))),
      Promise.all(
        [...new Set(available.map((row) => row.strategy_id))].map(
          async (id) => [id, (await records.storedStrategy(id)).name] as const,
        ),
      ),
    ]);
    const names = new Map(strategyNames);
    const progress = new Map(
      positions.progress.map((row) => [row.monitor_id, row]),
    );
    return c.json({
      strategies: strategyNames.map(([id, name]) => ({ id, name })),
      open: positions.open,
      history: positions.history,
      monthly,
      next: positions.next,
      monitors: views.map((view) => ({
        ...view,
        strategy_name: names.get(view.strategy_id)!,
        through: progress.get(view.id)?.through ?? null,
        replaying: progress.get(view.id)?.replaying ?? false,
      })),
    } satisfies MarketPositionsPage);
  });
  api.get('/monitors/:id/history', async (c) => {
    const { monitors } = get();
    const monitor = await monitors.get(c.req.param('id'), c.get('userId'));
    if (monitor.deleted) throw new StrategyError('MONITOR_NOT_FOUND', 404);
    const [history, view] = await Promise.all([
      monitors.history.read(
        monitor.id,
        c.req.query('before'),
        c.req.query('signalsBefore'),
      ),
      monitors.view(monitor),
    ]);
    return c.json({ ...history, monitor: view });
  });
  api.get('/monitors/:id/parameters', async (c) => {
    const { monitors, records } = get();
    const owner = c.get('userId');
    const row = await monitors.get(c.req.param('id'), owner);
    if (row.deleted) throw new StrategyError('MONITOR_NOT_FOUND', 404);
    const version = await records.version(owner, row.config.version_id);
    return c.json({
      defaults: monitorParameters(version.parameters),
      current: monitorParameters(
        { ...version.parameters, ...row.config.parameters },
        row.config.duration,
      ),
      fill_settings: monitorFillSettings(row.config),
      revision: row.revision,
      canEdit: !!c.get('isAdmin'),
    });
  });
  api.get('/monitors', async (c) => {
    const { monitors, records, config } = get();
    const owner = c.get('userId'),
      symbol = c.req.query('symbol');
    if (!symbol || !shape.symbol.safeParse(symbol).success)
      throw new StrategyError('INVALID_MONITOR_CONFIG');
    const rawFrom = c.req.query('from'),
      rawTo = c.req.query('to');
    const range =
      rawFrom !== undefined || rawTo !== undefined
        ? { from: Number(rawFrom), to: Number(rawTo) }
        : undefined;
    if (
      range &&
      (!Number.isFinite(range.from) ||
        !Number.isFinite(range.to) ||
        range.from < 0 ||
        range.from >= range.to)
    )
      throw new StrategyError('INVALID_MONITOR_CONFIG');
    const rows = (await monitors.list(owner)).filter(
      (row) =>
        (row.config.display_symbol ?? row.config.symbol) === symbol &&
        marketEngines(config).includes(row.config.display_engine ?? row.engine),
    );
    return c.json(
      await Promise.all(
        rows.map(async (row) => {
          const [monitor, strategy, signals, overlay, chart] =
            await Promise.all([
              monitors.view(row),
              records.storedStrategy(row.strategy_id),
              monitors.signals(owner, row.id),
              monitors.overlay(row.id),
              monitors.history.chart(row.id, range),
            ]);
          return {
            ...monitor,
            strategy_name: strategy.name,
            notifications: strategyNotifications(
              row.notifications ?? strategy.notifications,
            ),
            signals,
            overlay,
            ...chart,
          };
        }),
      ),
    );
  });
  api.get('/:strategyId/monitors', async (c) => {
    const { records, monitors } = get();
    await records.storedStrategy(c.req.param('strategyId'));
    return c.json(
      await Promise.all(
        (await monitors.list(c.get('userId'), c.req.param('strategyId'))).map(
          (row) => monitors.view(row),
        ),
      ),
    );
  });
  api.post('/:strategyId/monitors', async (c) => {
    if (!c.get('isAdmin'))
      throw new StrategyError('SCRIPT_EXECUTION_ADMIN_REQUIRED', 403);
    const parsed = createMonitorSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) throw new StrategyError('INVALID_MONITOR_CONFIG');
    const { records, monitors, state, config, wake } = get();
    const owner = c.get('userId'),
      strategyId = c.req.param('strategyId');
    await editable(strategyId);
    const version = parsed.data.version_id
      ? await records.version(owner, parsed.data.version_id)
      : await records.primaryVersion(owner, strategyId);
    if (version.strategy_id !== strategyId)
      throw new StrategyError('VERSION_NOT_FOUND', 404);
    const engine = marketEngine(config, parsed.data.symbol);
    const native = parsed.data.simulation_engine === 'tqsdk';
    if (parsed.data.option_execution) {
      if (
        engine === 'binance' ||
        native ||
        (parsed.data.execution_model &&
          parsed.data.execution_model !== 'actual_contract')
      )
        throw new StrategyError('INVALID_MONITOR_CONFIG');
      if (!(await hasOptionProduct(state, engine, parsed.data.symbol)))
        delete parsed.data.option_execution;
    }
    if (native && !actualFuture.test(parsed.data.symbol))
      throw new StrategyError('TQ_ACTUAL_FUTURES_ONLY');
    if (native && (!config.tqUser || !config.tqPassword))
      throw new StrategyError('TQ_AUTH_REQUIRED');
    if (native && parsed.data.calendar)
      throw new StrategyError('TQ_CALENDAR_UNSUPPORTED');
    if (
      native &&
      parsed.data.execution_model &&
      parsed.data.execution_model !== 'actual_contract'
    )
      throw new StrategyError('TQ_ACTUAL_FUTURES_ONLY');
    if (
      native &&
      parsed.data.history_start &&
      parsed.data.history_start >= Date.now() / 1000
    )
      throw new StrategyError('INVALID_MONITOR_CONFIG');
    const item = native
      ? null
      : await state.instrument(engine, parsed.data.symbol);
    const executionModel = native
      ? 'actual_contract'
      : monitorExecutionModel(parsed.data);
    if (
      !native &&
      (!item ||
        item.expired ||
        item.kind === 'option' ||
        (item.kind === 'crypto' &&
          (!item.cryptoRules ||
            executionModel !== 'actual_contract' ||
            !marketEngines(config).includes('binance'))) ||
        (isIndexSymbol(item.symbol) &&
          executionModel !== 'points' &&
          !parsed.data.option_execution) ||
        (executionModel === 'continuous_price' && item.kind !== 'continuous') ||
        !supports(engine, item) ||
        (item.kind === 'continuous' && !continuousFamily(item.symbol)))
    )
      throw new StrategyError('UNSUPPORTED_INSTRUMENT');
    const stock = item?.kind === 'stock';
    const points = executionModel === 'points';
    let paperAccount;
    if (parsed.data.paper_account_id) {
      if (
        points ||
        (item &&
          item.kind !== 'continuous' &&
          !parsed.data.option_execution &&
          !paperTradable(item))
      )
        throw new StrategyError('MONITOR_PAPER_UNTRADEABLE');
      paperAccount = await paperBinding(
        owner,
        parsed.data.paper_account_id,
        engine === 'binance',
      );
    }
    const rules = parsed.data.rules ?? {
      multiplier: stock
        ? 1
        : item?.symbol.startsWith(NEAR_PREFIX)
          ? (item.volumeMultiple ?? 200)
          : 200,
      margin_rate: stock ? 1 : 0.12,
      lot_size: stock ? 100 : 1,
      t_plus_one: stock,
      fees: {
        mode: 'fixed',
        per_unit: 0,
        rate: 0,
        minimum: 0,
        close_today_per_unit: null,
        close_today_rate: null,
        sell_tax_rate: 0,
      },
    };
    const calculation = parsed.data.parameter_overrides
      ? resolveMonitorParameters(
          version.parameters,
          parsed.data.parameter_overrides,
        )
      : {
          parameters: parsed.data.parameters ?? version.parameters,
          // Older chart clients sent their chart period without parameters.
          duration:
            (parsed.data.parameters === undefined
              ? undefined
              : parsed.data.duration) ??
            strategyHintDuration(version.parameters) ??
            60,
        };
    const { notifications, notifications_enabled, ...monitorConfig } =
      monitorSchema.parse({
        ...parsed.data,
        version_id: parsed.data.version_id ?? version.id,
        ...(parsed.data.display_symbol || native
          ? {
              display_symbol: parsed.data.display_symbol ?? parsed.data.symbol,
              display_engine: marketEngine(
                config,
                parsed.data.display_symbol ?? parsed.data.symbol,
              ),
            }
          : {}),
        ...(native
          ? {
              execution_model: 'actual_contract',
              tq_options: resolveTqOptions(config, parsed.data.tq_options),
              history_start:
                parsed.data.history_start ??
                Math.floor(Date.now() / 1000) - 3650 * 86400,
            }
          : {}),
        ...calculation,
        ...monitorFillSettings(parsed.data),
        ...(points || parsed.data.option_execution
          ? { execution_model: executionModel }
          : {}),
        initial_cash: points ? 1 : (parsed.data.initial_cash ?? 1_000_000),
        rules:
          item?.kind === 'crypto'
            ? cryptoTradingRules(item.symbol, parsed.data.crypto)
            : points || native
              ? structuredClone(POINT_BACKTEST_RULES)
              : stock
                ? { ...rules, multiplier: 1, margin_rate: 1 }
                : rules,
      });
    const monitor = await monitors.create(
      owner,
      strategyId,
      version.number,
      native ? 'tqsdk' : engine,
      normalizeOptionParameters({
        ...monitorConfig,
        ...paperAccount,
      }),
      {
        notifications: strategyNotifications(
          notifications ?? {
            channels: {
              toast: { enabled: true },
              desktop: { enabled: false },
              sound: { enabled: true },
            },
          },
        ),
        notifications_enabled: notifications_enabled ?? true,
        version_name: strategyVersionName(version),
      },
    );
    wake();
    return c.json(monitor, 201);
  });
  api.patch('/monitors/:id', async (c) => {
    const parsed = z
      .object({
        revision: z.number().int().positive(),
        enabled: z.boolean().optional(),
        paper_trading_enabled: z.boolean().optional(),
        paper_account_id: monitorSchema.shape.paper_account_id,
        notifications_enabled: z.boolean().optional(),
        notifications: strategyNotificationsSchema.optional(),
        parameter_overrides: overridesSchema,
        slippage_ticks: monitorSchema.shape.slippage_ticks,
        participation_rate: monitorSchema.shape.participation_rate,
        recalculate: z.boolean().optional(),
        deleted: z.boolean().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new StrategyError('INVALID_MONITOR_CONFIG');
    const { monitors, records, wake } = get();
    const owner = c.get('userId'),
      row = await monitors.get(c.req.param('id'), owner);
    const overrides = parsed.data.parameter_overrides;
    const { paper_trading_enabled: trading, paper_account_id: accountId } =
      parsed.data;
    if (
      (accountId && !trading) ||
      (trading !== undefined && parsed.data.deleted)
    )
      throw new StrategyError('INVALID_MONITOR_CONFIG');
    const { participation_rate, slippage_ticks } = parsed.data;
    const editsCalculation =
      overrides !== undefined ||
      participation_rate !== undefined ||
      slippage_ticks !== undefined;
    const recalculate = parsed.data.recalculate === true;
    if (recalculate && (!overrides || !row.config.option_execution))
      throw new StrategyError('INVALID_MONITOR_CONFIG');
    if (editsCalculation && parsed.data.deleted)
      throw new StrategyError('INVALID_MONITOR_CONFIG');
    if (
      editsCalculation ||
      trading ||
      (parsed.data.enabled && !parsed.data.deleted && !row.enabled)
    ) {
      if (!c.get('isAdmin'))
        throw new StrategyError('SCRIPT_EXECUTION_ADMIN_REQUIRED', 403);
      await editable(row.strategy_id);
    }
    let paperConfig;
    if (trading) {
      if (monitorExecutionModel(row.config) === 'points')
        throw new StrategyError('MONITOR_PAPER_UNTRADEABLE');
      const id = accountId ?? row.config.paper_account_id;
      if (!id) throw new StrategyError('PAPER_GROUP_MISSING', 404);
      if (monitorPaperEnabled(row.config) && id !== row.config.paper_account_id)
        throw new StrategyError('INVALID_MONITOR_CONFIG');
      const binding = await paperBinding(owner, id, row.engine === 'binance');
      if (!monitorPaperEnabled(row.config))
        paperConfig = { ...row.config, ...binding };
    } else if (trading === false) {
      paperConfig = { ...row.config, paper_trading_enabled: false };
    }
    let calculation;
    if (editsCalculation) {
      if (row.deleted) throw new StrategyError('MONITOR_NOT_FOUND', 404);
      const currentFills = monitorFillSettings(row.config);
      const fills = {
        slippage_ticks: slippage_ticks ?? currentFills.slippage_ticks,
        participation_rate:
          participation_rate ?? currentFills.participation_rate,
      };
      if (
        !usesVolumeParticipation(row.config) &&
        fills.participation_rate !== 1
      )
        throw new StrategyError('INVALID_MONITOR_CONFIG');
      let next = {
        parameters: row.config.parameters,
        duration: row.config.duration,
      };
      let changed = !isDeepStrictEqual(currentFills, fills);
      if (overrides) {
        const version = await records.version(owner, row.config.version_id);
        const updated = resolveMonitorParameters(version.parameters, overrides);
        const current = monitorParameters(
          { ...version.parameters, ...row.config.parameters },
          row.config.duration,
        );
        if (
          !isDeepStrictEqual(
            current,
            monitorParameters(updated.parameters, updated.duration),
          )
        ) {
          next = updated;
          changed = true;
        }
      }
      if (changed || recalculate) calculation = { ...next, ...fills };
    }
    const result = await monitors.update(
      owner,
      row.id,
      parsed.data.revision,
      (parsed.data.enabled ?? row.enabled) && !parsed.data.deleted,
      parsed.data.deleted,
      {
        ...(paperConfig && { config: paperConfig }),
        ...(parsed.data.notifications === undefined
          ? {}
          : { notifications: parsed.data.notifications }),
        ...(parsed.data.notifications_enabled === undefined
          ? {}
          : { notifications_enabled: parsed.data.notifications_enabled }),
      },
      calculation,
    );
    wake();
    return c.json(result);
  });
  api.get('/monitors/:id/signals', async (c) =>
    c.json(await get().monitors.signals(c.get('userId'), c.req.param('id'))),
  );
  return api;
}
