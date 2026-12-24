import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import { signalRoutes, monitorSchema } from '../server/signals/routes.js';
import { strategyDataRoutes } from '../server/sdk/routes.js';
import { monitorExecutionModel, monitorPaperEnabled } from '../signal-types.js';
import {
  defaultPaperSettings,
  defaultCryptoSettings,
} from '../paper-trading.js';
import { runSignalProcess } from '../server/signals/process.js';
import { input, start, actual } from './strategy-fixture.js';
import { collectSnapshot } from '../server/strategies/snapshot.js';
import { StrategyStore } from '../server/strategies/store.js';
import type { StateStore } from '../server/state-store.js';
import type { QuantConfig } from '../server/config.js';
import { MonitorStore, type StoredMonitor } from '../server/signals/store.js';
import { runInNewContext } from 'node:vm';
import { NotificationService } from '../../../apps/server/src/modules/notifications/service.js';
import type {
  NotificationStore,
  NotificationRecord,
} from '../../../apps/server/src/modules/notifications/store.js';

const config = () =>
  monitorSchema.parse({ ...input(randomUUID(), actual), warmup_days: 1 });
test('legacy monitor settings match the engine that produced the saved history', async (t) => {
  const store = new MonitorStore(
    { clickhouseDatabase: 'test' } as QuantConfig,
    'test',
  );
  for (const [simulation_engine, expectedSlip] of [
    ['builtin', 0],
    ['tqsdk', 2],
  ] as const) {
    const legacy = {
      ...config(),
      simulation_engine,
      slippage_ticks: 2,
      participation_rate: undefined,
    };
    const read = t.mock.method(store, 'rows', async () => [
      { payload: JSON.stringify({ config: legacy }) },
    ]);
    const record = await store.get('legacy');
    assert.equal(record.config.slippage_ticks, expectedSlip);
    read.mock.restore();
  }
});
test('monitor creation uses shared strategies and enforces administrator, version binding and parameter validation', async () => {
  const value = config(),
    calls: unknown[] = [];
  let versionParameters: Record<string, unknown> = { lookback: 42 };
  const account = {
    id: randomUUID(),
    name: '策略测试账户',
    settings: defaultPaperSettings,
  };
  const crypto = {
    id: randomUUID(),
    name: 'Demo',
    settings: { ...defaultCryptoSettings, execution: 'binance-demo' as const },
  };
  const app = new Hono<PluginHttpEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', 'alice');
    c.set('isAdmin', c.req.header('admin') === 'yes');
    await next();
  });
  app.route(
    '/strategies',
    signalRoutes(() => ({
      config: { engine: 'tqsdk' } as QuantConfig,
      paper: {
        groups: async (owner) => (owner === 'alice' ? [account, crypto] : []),
      },
      state: {
        instrument: async (_engine: string, symbol: string) => ({
          symbol,
          kind: symbol.includes('@') ? 'continuous' : 'future',
          volumeMultiple:
            symbol.endsWith('.IH') || symbol.endsWith('.IF') ? 300 : 200,
          exchange: 'CFFEX',
          expired: false,
        }),
      } as unknown as StateStore,
      records: {
        storedStrategy: async () => ({ enabled: true, status: 'active' }),
        version: async () => ({
          strategy_id: 'strategy',
          number: 1,
          parameters: versionParameters,
        }),
      } as unknown as StrategyStore,
      monitors: {
        create: async (...args: unknown[]) => {
          calls.push(args);
          return { id: 'monitor' };
        },
      } as unknown as MonitorStore,
      wake: () => calls.push('wake'),
    })),
  );
  const request = (body: unknown, admin = 'yes', id = 'strategy') =>
    app.request(`/strategies/${id}/monitors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', admin },
      body: JSON.stringify(body),
    });
  assert.equal((await request(value, 'no')).status, 403);
  assert.equal((await request({ ...value, warmup_days: 0 })).status, 400);
  assert.equal((await request(value, 'yes', 'foreign')).status, 404);
  assert.equal(calls.length, 0);
  assert.equal((await request(value)).status, 201);
  assert.equal(calls.length, 2);
  assert.equal(
    (
      await request({
        version_id: value.version_id,
        symbol: value.symbol,
        duration: value.duration,
      })
    ).status,
    201,
  );
  const defaults = (calls[2] as unknown[])[4] as ReturnType<typeof config>;
  assert.deepEqual(
    defaults.parameters,
    { lookback: 42 },
    'minimal creation uses selected published version parameters',
  );
  assert.equal(defaults.version_id, value.version_id);
  assert.equal(defaults.duration, value.duration);
  assert.equal(defaults.initial_cash, 1_000_000);
  assert.equal(defaults.participation_rate, 1);
  assert.equal(defaults.slippage_ticks, 0);
  assert.equal(defaults.rules.lot_size, 1);
  assert.deepEqual(defaults.events, { entry: true, exit: true });
  assert.deepEqual(
    (calls[0] as unknown[])[4],
    value,
    'explicit legacy configuration remains intact',
  );
  versionParameters = { lookback: 42, duration: 300 };
  assert.equal(
    (
      await request({
        version_id: value.version_id,
        symbol: value.symbol,
        duration: 60,
      })
    ).status,
    201,
  );
  const fixed = (calls[4] as unknown[])[4] as ReturnType<typeof config>;
  assert.equal(
    fixed.duration,
    300,
    'published strategy duration takes priority over the chart in minimal market hints',
  );
  assert.equal(fixed.parameters.duration, 300);
  assert.equal((await request(value)).status, 201);
  assert.deepEqual(
    (calls[6] as unknown[])[4],
    value,
    'explicit legacy calculation inputs remain authoritative',
  );
  for (const duration of [undefined, 900, 86400]) {
    assert.equal(
      (
        await request({
          version_id: value.version_id,
          symbol: value.symbol,
          duration,
        })
      ).status,
      201,
    );
    assert.equal(
      ((calls.at(-2) as unknown[])[4] as ReturnType<typeof config>).duration,
      300,
      'market hints derive the strategy period even when an old client sends a different chart period',
    );
  }
  versionParameters = { lookback: 42 };
  assert.equal(
    (
      await request({
        version_id: value.version_id,
        symbol: value.symbol,
        duration: 900,
      })
    ).status,
    201,
  );
  assert.equal(
    ((calls.at(-2) as unknown[])[4] as ReturnType<typeof config>).duration,
    60,
    'versions without a configured duration use the SDK minute default, independently of chart period',
  );
  versionParameters = { fast: 10, slow: 30, duration: 60 };
  const custom = { ...value, parameter_overrides: { fast: 5, duration: 300 } };
  assert.equal((await request(custom)).status, 201);
  const loaded = (calls.at(-2) as unknown[])[4] as ReturnType<typeof config>;
  assert.deepEqual(loaded.parameters, { fast: 5, slow: 30, duration: 300 });
  assert.equal(loaded.duration, 300);
  assert.deepEqual(versionParameters, { fast: 10, slow: 30, duration: 60 });
  const option_execution = {
    target_leverage: 31,
    stop_loss_pct: 8,
    take_profit_pct: 14,
  };
  const optionMonitor = { ...value, symbol: 'KQ.m@CFFEX.IM', option_execution };
  assert.equal((await request(optionMonitor)).status, 201);
  const optionConfig = (calls.at(-2) as unknown[])[4] as ReturnType<
    typeof config
  >;
  assert.deepEqual(optionConfig.option_execution, { mode: 'time_value_third' });
  assert.equal(optionConfig.parameters.option_stop_loss_pct, 8);
  assert.equal(optionConfig.parameters.option_take_profit_pct, 14);
  assert.equal(monitorExecutionModel(optionConfig), 'actual_contract');
  assert.equal(
    (await request({ ...optionMonitor, simulation_engine: 'tqsdk' })).status,
    400,
  );
  for (const product of ['IM', 'IF', 'IH']) {
    const symbol = 'NEAR@CFFEX.' + product;
    const near = {
      version_id: value.version_id,
      simulation_engine: 'builtin',
      symbol,
      display_symbol: symbol,
      paper_account_id: account.id,
    };
    for (const extra of [
      {},
      { execution_model: 'continuous_price' },
      { option_execution },
    ]) {
      const response = await request({ ...near, ...extra });
      assert.equal(response.status, 201, await response.text());
      const created = (calls.at(-2) as unknown[])[4] as ReturnType<
        typeof config
      >;
      assert.equal(created.symbol, symbol);
      assert.equal(created.display_symbol, symbol);
      assert.equal(created.rules.multiplier, product === 'IM' ? 200 : 300);
      assert.equal(created.paper_account_id, account.id);
      assert.equal(
        monitorExecutionModel(created),
        extra.option_execution ? 'actual_contract' : 'continuous_price',
      );
      assert.equal(
        created.option_execution?.mode,
        extra.option_execution ? 'time_value_third' : undefined,
      );
    }
    assert.equal(
      (await request({ ...near, simulation_engine: 'tqsdk' })).status,
      400,
    );
    assert.equal(
      (
        await request({
          ...near,
          option_execution,
          execution_model: 'continuous_price',
        })
      ).status,
      400,
    );
  }
  assert.equal(
    (await request({ ...value, symbol: 'KQ.i@CFFEX.IM' })).status,
    400,
  );
  const current = {
    ...optionMonitor,
    option_execution: { mode: 'time_value_third' },
  };
  assert.equal((await request(current)).status, 201);
  assert.equal(
    (await request({ ...current, participation_rate: 0.5, slippage_ticks: 2 }))
      .status,
    201,
  );
  const fills = (calls.at(-2) as unknown[])[4] as ReturnType<typeof config>;
  assert.equal(fills.participation_rate, 0.5);
  assert.equal(fills.slippage_ticks, 2);
  for (const invalid of [
    { participation_rate: 0 },
    { participation_rate: 1.01 },
    { slippage_ticks: -1 },
  ])
    assert.equal((await request({ ...current, ...invalid })).status, 400);
  assert.equal(
    (await request({ ...current, option_execution: { mode: 'unknown' } }))
      .status,
    400,
  );
  for (const parameter_overrides of [[], { duration: 17 }, { symbol: actual }])
    assert.equal(
      (await request({ ...value, parameter_overrides })).status,
      400,
    );
  assert.equal(
    (await request({ ...value, paper_account_id: randomUUID() })).status,
    404,
  );
  assert.equal(
    (await request({ ...value, paper_account_id: crypto.id })).status,
    400,
  );
  assert.equal(
    (
      await request({
        ...value,
        paper_account_id: account.id,
        paper_account_name: '伪造',
      })
    ).status,
    201,
  );
  const bound = (calls.at(-2) as unknown[])[4] as Record<string, unknown>;
  assert.equal(bound.paper_account_id, account.id);
  assert.equal(bound.paper_account_name, account.name);
});

test('paper trading switches on an existing monitor without replacing its calculation or notification settings', async (t) => {
  const account = {
    id: randomUUID(),
    name: '测试',
    settings: defaultPaperSettings,
  };
  const store = new MonitorStore(
    { clickhouseDatabase: 'test' } as QuantConfig,
    'test',
  );
  let stored: StoredMonitor = {
    id: randomUUID(),
    user_id: 'alice',
    strategy_id: 'strategy',
    version_number: 1,
    revision: 1,
    updated_at: new Date().toISOString(),
    config: config(),
    engine: 'tqsdk',
    enabled: true,
    deleted: false,
    notifications_enabled: false,
  };
  const original = stored;
  t.mock.method(store, 'get', async () => stored);
  t.mock.method(store, 'runtime', async () => undefined);
  t.mock.method(
    store,
    'execute',
    async (_query: string, _params: unknown, body: string) => {
      const { payloads } = JSON.parse(body);
      assert.equal(payloads.length, 1);
      stored = JSON.parse(payloads[0]);
      return { writtenRows: 1 };
    },
  );
  const app = new Hono<PluginHttpEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', 'alice');
    c.set('isAdmin', c.req.header('admin') === 'yes');
    await next();
  });
  app.route(
    '/',
    signalRoutes(() => ({
      config: { engine: 'tqsdk' } as QuantConfig,
      state: {} as StateStore,
      records: {
        storedStrategy: async () => ({ enabled: true }),
      } as unknown as StrategyStore,
      paper: { groups: async (owner) => (owner === 'alice' ? [account] : []) },
      monitors: store,
      wake() {},
    })),
  );
  const patch = (
    enabled: boolean,
    id?: string,
    admin = 'yes',
    revision = stored.revision,
  ) =>
    app.request('/monitors/' + original.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', admin },
      body: JSON.stringify({
        revision,
        paper_trading_enabled: enabled,
        paper_account_id: id,
      }),
    });
  assert.equal(monitorPaperEnabled(stored.config), false);
  assert.equal((await patch(true, account.id, 'no')).status, 403);
  assert.equal((await patch(true, randomUUID())).status, 404);
  assert.equal((await patch(true)).status, 404);
  assert.equal((await patch(true, account.id)).status, 200);
  assert.equal(monitorPaperEnabled(stored.config), true);
  assert.equal(stored.config.paper_account_name, account.name);
  assert.ok(stored.config.paper_trading_since);
  assert.equal((await patch(false, undefined, 'yes', 1)).status, 409);
  assert.equal((await patch(false, undefined, 'no')).status, 200);
  assert.equal(monitorPaperEnabled(stored.config), false);
  assert.equal(stored.config.paper_account_id, account.id);
  assert.equal((await patch(true)).status, 200);
  assert.equal(monitorPaperEnabled(stored.config), true);
  assert.equal(stored.id, original.id);
  assert.equal(stored.revision, 4);
  assert.equal(stored.enabled, true);
  assert.equal(stored.notifications_enabled, false);
  assert.deepEqual(stored.config.parameters, original.config.parameters);
});

test('editing market parameters uses the loaded version and rebuilds only when effective inputs change', async () => {
  const cfg = {
    ...config(),
    participation_rate: undefined,
    slippage_ticks: undefined,
    duration: 180,
    parameters: { fast: 5 },
    option_execution: { mode: 'time_value_third' as const },
  };
  const version = { slow: 30, duration: 60, fast: 10, symbol: 'from-version' };
  let calculation: unknown;
  let writes = 0;
  const app = new Hono<PluginHttpEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', 'alice');
    c.set('isAdmin', c.req.header('admin') === 'yes');
    await next();
  });
  app.route(
    '/strategies',
    signalRoutes(() => ({
      config: {} as QuantConfig,
      state: {} as StateStore,
      records: {
        storedStrategy: async () => ({ enabled: true, status: 'active' }),
        version: async (owner: string, id: string) => {
          assert.equal(owner, 'alice');
          assert.equal(id, cfg.version_id);
          return { parameters: version };
        },
      } as unknown as StrategyStore,
      monitors: {
        get: async (id: string, owner: string) => {
          assert.equal(id, 'monitor');
          assert.equal(owner, 'alice');
          return {
            id,
            strategy_id: 'strategy',
            config: cfg,
            revision: 7,
            enabled: true,
            deleted: false,
          };
        },
        update: async (...args: Parameters<MonitorStore['update']>) => {
          writes++;
          calculation = args[6];
          assert.deepEqual(args.slice(0, 4), ['alice', 'monitor', 7, true]);
          return { id: calculation ? 'fresh' : 'monitor' };
        },
      } as unknown as MonitorStore,
      wake: () => {},
    })),
  );
  const path = '/strategies/monitors/monitor';
  const response = await app.request(path + '/parameters');
  const legacyFills = { participation_rate: 0.1, slippage_ticks: 0 };
  assert.deepEqual(await response.json(), {
    defaults: { fast: 10, slow: 30, duration: 60 },
    current: { fast: 5, slow: 30, duration: 180 },
    fill_settings: legacyFills,
    revision: 7,
    canEdit: false,
  });
  const patch = (
    parameter_overrides: unknown,
    admin = 'yes',
    recalculate = false,
    fills = {},
  ) =>
    app.request(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', admin },
      body: JSON.stringify({
        revision: 7,
        parameter_overrides,
        recalculate,
        ...fills,
      }),
    });
  assert.equal((await patch({ fast: 7 }, 'no')).status, 403);
  assert.equal((await patch({ duration: 17 })).status, 400);
  assert.equal(
    (await patch(undefined, 'no', false, { slippage_ticks: 1 })).status,
    403,
  );
  assert.equal(
    (await patch(undefined, 'yes', false, { participation_rate: 0 })).status,
    400,
  );
  assert.equal(writes, 0);
  assert.equal((await patch({ slow: 30, fast: 5, duration: 180 })).status, 200);
  assert.equal(calculation, undefined);
  const same = { slow: 30, fast: 5, duration: 180 };
  assert.equal((await patch(same, 'no', true)).status, 403);
  assert.equal((await patch(same, 'yes', true)).status, 200);
  assert.deepEqual(calculation, {
    ...legacyFills,
    parameters: cfg.parameters,
    duration: cfg.duration,
  });
  assert.equal((await patch({ fast: 7, duration: '300' })).status, 200);
  assert.deepEqual(calculation, {
    ...legacyFills,
    parameters: { ...version, fast: 7, duration: 300 },
    duration: 300,
  });
  assert.equal((await patch({})).status, 200);
  assert.deepEqual(calculation, {
    ...legacyFills,
    parameters: version,
    duration: 60,
  });
  const updatedFills = { participation_rate: 0.2, slippage_ticks: 1 };
  assert.equal(
    (await patch(undefined, 'yes', false, updatedFills)).status,
    200,
  );
  assert.deepEqual(calculation, {
    ...updatedFills,
    parameters: cfg.parameters,
    duration: cfg.duration,
  });
  assert.equal((await patch(undefined, 'yes', false, legacyFills)).status, 200);
  assert.equal(calculation, undefined);
  assert.deepEqual(cfg.parameters, { fast: 5 });
});

test('hosted IM monitor submits on the first source event with only the previous MO minute', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'signal-option-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const option = 'CFFEX.MO2611-C-5000';
  const cutoff = start + 60;
  const received = cutoff + 60.25;
  const bar = (symbol: string, time: number, price: number) => ({
    symbol,
    time,
    duration: 60,
    open: price,
    high: price,
    low: price,
    close: price,
    volume: 20,
  });
  await writeFile(
    join(directory, 'config.json'),
    JSON.stringify({
      ...config(),
      slippage_ticks: 1,
      option_execution: { mode: 'time_value_third' },
      calendar: { '2026-10-19': true, '2026-10-20': true },
    }),
  );
  await writeFile(
    join(directory, 'strategy.py'),
    `from quant_sdk import Strategy
class Enter(Strategy):
    def on_start(self, ctx):
        ctx.data.subscribe(ctx.params['symbol'], 60)
    def on_bar(self, ctx, bar):
        ctx.orders.target_position(bar.symbol, 1)
    def on_fill(self, ctx, fill):
        assert fill['execution_symbol'] == '${option}'
        assert abs(fill['execution_price'] - 84.2) < 1e-8
        assert ctx.position(ctx.params['symbol']) == 1
`,
  );
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10000);
  t.after(() => clearTimeout(timer));
  let ready = false,
    sent = false;
  const orders: { symbol: string; order_id: string; entry_time: number }[] = [];
  const quotes: unknown[] = [];
  const signals: unknown[] = [];
  await assert.rejects(
    runSignalProcess(
      'python3',
      [
        fileURLToPath(
          new URL('../worker/strategy_monitor.py', import.meta.url),
        ),
        fileURLToPath(new URL('../sdk', import.meta.url)),
        directory,
      ],
      directory,
      abort.signal,
      async (message) => {
        if (message.kind === 'ready') return (ready = true);
        if (message.kind === 'history' || message.kind === 'overlay')
          return true;
        if (message.kind === 'checkpoint') {
          const saved = message.checkpoint as { paper_orders?: typeof orders };
          orders.push(...(saved.paper_orders ?? []));
          return true;
        }
        if (message.kind === 'option_quote') {
          assert.ok(ready);
          assert.equal(message.observed, received);
          assert.equal(message.symbol, option);
          quotes.push(message.order_id);
          return { price: 84, time: received + 0.25 };
        }
        if (message.kind === 'signal') {
          signals.push(message.signal);
          setTimeout(() => abort.abort(), 20);
          return true;
        }
        switch (message.path) {
          case '/instruments/' + actual:
            return { symbol: actual, kind: 'future', priceTick: 0.2 };
          case '/history/range':
            return { start: cutoff };
          case '/sessions':
            return { id: 'a1', cursor: '0', serverTime: cutoff };
          case '/sessions/a1':
            return {};
          case '/sessions/a1/events': {
            const batches = sent
              ? []
              : [
                  {
                    quotes: [],
                    bars: [bar(actual, cutoff, 5050)],
                    receivedAt: received,
                  },
                ];
            sent = true;
            return { cursor: '1', status: { state: 'syncing' }, batches };
          }
          case '/option-chain':
            return [{ symbol: option, kind: 'option', priceTick: 0.2 }];
          case '/option-volume-prefix':
            return [];
          case '/option-minutes':
            assert.equal((message.params as { start: number }).start, start);
            return {
              bars: [bar(option, start, 75), bar('SSE.000852', start, 5050)],
              next: null,
            };
          default:
            throw new Error('Unexpected market request ' + message.path);
        }
      },
    ),
    /用户中止/,
  );
  assert.equal(orders.length, 1);
  assert.equal(orders[0].symbol, option);
  assert.equal(orders[0].entry_time, received + 0.25);
  assert.deepEqual(quotes, [orders[0].order_id]);
  assert.equal(signals.length, 1);
});

for (const [monitorSymbol, executionModel] of [
  [actual, 'actual_contract'],
  ['BINANCE.BTCUSDT-PERP', 'actual_contract'],
  ['KQ.m@CFFEX.IM', 'actual_contract'],
  ['KQ.m@CFFEX.IM', 'continuous_price'],
  ['NEAR@CFFEX.IM', 'continuous_price'],
  ['NEAR@CFFEX.IM', 'actual_contract'],
  ['SSE.000852', 'points'],
  ['SZSE.399006', 'points'],
] as const)
  test(
    `real Python ${monitorSymbol} ${executionModel}: full-history replay, entry/reversal/risk exits and checkpoint recovery`,
    { timeout: 45000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'signal-monitor-test-'));
      const sdk = fileURLToPath(new URL('../sdk', import.meta.url)),
        worker = fileURLToPath(
          new URL('../worker/strategy_monitor.py', import.meta.url),
        );
      const settings = { ...config(), execution_model: executionModel };
      const points = executionModel === 'points';
      // Even a worker started unbound must report live fills for a later switch.
      if (monitorSymbol === 'BINANCE.BTCUSDT-PERP')
        settings.paper_account_id = randomUUID();
      const orders: {
        offset: string;
        side: string;
        quantity: number;
        entry_signal: string;
        entry_time: number;
      }[] = [];
      const simulated = executionModel !== 'actual_contract';
      settings.symbol = monitorSymbol;
      const perpetual = monitorSymbol === 'BINANCE.BTCUSDT-PERP';
      if (perpetual) {
        const { cryptoTradingRules } = await import('../strategy-types.js');
        settings.rules = cryptoTradingRules(monitorSymbol);
      }
      settings.calendar = { ...settings.calendar, '2026-10-18': false };
      const source = `from quant_sdk import Strategy
class Signals(Strategy):
    def on_start(self, ctx):
        self._duration = int(ctx.params['duration'])
        ctx.state['n'] = 0
        if ctx.params['execution_model'] in ('continuous_price', 'points'):
            assert ctx.mode == 'backtest'
            assert ctx.data.instrument(ctx.params['symbol']).kind == 'future'
        ctx.data.subscribe(ctx.params['symbol'], 60)
    def on_bar(self, ctx, bar):
        if bar.duration != self._duration:
            return
        contract = ctx.data.resolve_contract(bar.symbol)
        n = ctx.state.get('n', 0) + 1
        ctx.state['n'] = n
        if n == 1:
            ctx.orders.target_position(contract, ${perpetual ? '.023, leverage=5' : '1'}, reason='entry')
        elif n == 2:
            entry = ctx.orders.target_position(contract, ${perpetual ? '-.023, leverage=3' : '-1'}, reason='reverse')
            ctx.set_risk_levels(contract, entry_id=entry, stop_loss=105)
`;
      const cutoff = start + 120;
      const bar = (time: number, high = 102) => ({
        symbol: actual,
        duration: 60,
        time,
        open: 100,
        high,
        low: 99,
        close: 101,
        volume: points ? 0 : 10000,
      });
      const chartBar = (value: ReturnType<typeof bar>, symbol: string) => ({
        ...value,
        symbol,
        ...(symbol.startsWith('KQ.m@') && !simulated
          ? {
              open: value.open + 20,
              high: value.high + 20,
              low: value.low + 20,
              close: value.close + 20,
            }
          : {}),
      });
      const warmup = [bar(start), bar(start + 60)];
      const live = [bar(cutoff), bar(cutoff + 60), bar(cutoff + 120, 106)];
      let checkpoint: unknown,
        ready = 0;
      const overlays: {
        levels: {
          stop_loss: number | null;
          chart_stop_loss: number | null;
          chart_time: number;
        }[];
      }[] = [];
      const signals: Record<string, unknown>[] = [];
      const history = new Map<string, Record<string, unknown>>();
      const summaries: Record<string, unknown>[] = [];
      async function execute(resume: boolean) {
        const abort = new AbortController();
        let polled = 0;
        const timer = setTimeout(() => abort.abort(), 15000);
        try {
          await assert.rejects(
            runSignalProcess(
              'python3',
              [worker, sdk, directory],
              directory,
              abort.signal,
              async (message) => {
                if (message.kind === 'history') {
                  const batch = message.batch as {
                    records: {
                      id: string;
                      kind: string;
                      payload: Record<string, unknown>;
                    }[];
                    summary?: Record<string, unknown>;
                  };
                  for (const row of batch.records)
                    history.set(row.kind + row.id, row.payload);
                  if (batch.summary) summaries.push(batch.summary);
                  return true;
                }
                if (message.kind === 'overlay') {
                  overlays.push(message.overlay as (typeof overlays)[number]);
                  return true;
                }
                if (message.kind === 'checkpoint') {
                  checkpoint = message.checkpoint;
                  const pending = (
                    checkpoint as { paper_orders?: typeof orders }
                  ).paper_orders;
                  if (pending) {
                    assert.equal(ready, 1);
                    orders.push(...pending);
                  }
                  return true;
                }
                if (message.kind === 'ready') {
                  ready++;
                  if (resume) setTimeout(() => abort.abort(), 20);
                  return true;
                }
                if (message.kind === 'signal') {
                  signals.push(message.signal as Record<string, unknown>);
                  if (signals.length === 1) setTimeout(() => abort.abort(), 20);
                  return true;
                }
                const path = String(message.path);
                if (path.startsWith('/instruments/'))
                  return {
                    symbol: decodeURIComponent(path.split('/').at(-1)!),
                    ...(perpetual
                      ? {
                          cryptoRules: {
                            step: 0.001,
                            min: 0.001,
                            max: 100,
                            minNotional: 1,
                          },
                        }
                      : {}),
                    kind: perpetual
                      ? 'crypto'
                      : path.includes('KQ') || path.includes('NEAR')
                        ? 'continuous'
                        : points
                          ? 'stock'
                          : 'future',
                    priceTick: 0.2,
                  };
                if (path === '/sessions' && message.method === 'POST')
                  return {
                    id: 'a1',
                    cursor: '0',
                    serverTime: resume ? cutoff + 181 : cutoff,
                    engine: 'tqsdk',
                    initialQuotes:
                      monitorSymbol === actual
                        ? []
                        : [
                            {
                              symbol: monitorSymbol,
                              time: cutoff,
                              underlying: actual,
                              last: 100,
                            },
                          ],
                  };
                if (path === '/sessions/a1' && message.method === 'DELETE')
                  return {};
                if (path === '/contracts') {
                  assert.equal(
                    simulated,
                    false,
                    'main-price simulation never requires actual mapping',
                  );
                  if (monitorSymbol.startsWith('NEAR@'))
                    assert.equal(
                      (message.params as { mapping: string }).mapping,
                      'near_index',
                    );
                  return {
                    mappings: [{ time: start - 86400, underlying: actual }],
                    next: null,
                  };
                }
                if (path === '/perpetual-minutes' && perpetual) {
                  const { start: from, end: to } = message.params as {
                    start: number;
                    end: number;
                  };
                  return [...warmup, ...live]
                    .filter((b) => b.time >= from && b.time < to)
                    .map((b) => ({
                      time: b.time,
                      mark_ohlc: [100, 102, 99, 101],
                      funding: b.time === cutoff ? [[cutoff, 0.001, 100]] : [],
                    }));
                }
                if (path === '/history/range') return { start, end: cutoff };
                if (path === '/history') {
                  if (simulated)
                    assert.equal(
                      (message.params as { execution_model: string })
                        .execution_model,
                      executionModel,
                    );
                  return {
                    bars: (resume ? [...warmup, ...live] : warmup).map((bar) =>
                      chartBar(
                        bar,
                        (message.params as { symbol: string }).symbol,
                      ),
                    ),
                    next: null,
                  };
                }
                if (path === '/sessions/a1/events') {
                  polled++;
                  return {
                    cursor: String(polled),
                    status: { state: 'syncing' },
                    batches:
                      polled === 1
                        ? live.map((bar) => ({
                            quotes: [],
                            bars:
                              monitorSymbol === actual
                                ? [bar]
                                : [bar, chartBar(bar, monitorSymbol)],
                            receivedAt: bar.time + 60,
                          }))
                        : [],
                  };
                }
                throw new Error(`Unexpected ${path}`);
              },
            ),
            /用户中止/,
          );
        } finally {
          clearTimeout(timer);
        }
      }
      try {
        await writeFile(join(directory, 'strategy.py'), source);
        await writeFile(
          join(directory, 'config.json'),
          JSON.stringify(settings),
        );
        await execute(false);
        assert.deepEqual(
          signals.map((v) => [v.type, v.side]),
          [['exit', 'short']],
          'past entries are saved without notifying',
        );
        assert.deepEqual(
          [...history.entries()]
            .filter(([id]) => id.startsWith('signal'))
            .map(([, v]) => [v.type, v.side]),
          [
            ['entry', 'long'],
            ['exit', 'long'],
            ['entry', 'short'],
            ['exit', 'short'],
          ],
        );
        assert.equal(
          [...history.keys()].filter((id) => id.startsWith('trade')).length,
          2,
        );
        assert.ok(
          summaries.some(
            (value) => (value.open_trades as unknown[]).length > 0,
          ),
          'current positions remain visible',
        );
        assert.equal(
          (summaries.at(-1)?.metrics as { trade_count: number }).trade_count,
          2,
        );
        assert.equal((summaries.at(-1)?.open_trades as unknown[]).length, 0);
        assert.ok(
          [...history.values()].some((value) =>
            (
              value as { risk_levels?: { stop_loss: number }[] }
            ).risk_levels?.some((level) => level.stop_loss === 105),
          ),
          'closed monitor trades retain the protection path after leaving the position',
        );
        assert.ok(checkpoint);
        assert.equal(summaries.at(-1)?.execution_model, executionModel);
        if (points) {
          const summary = summaries.at(-1)!;
          assert.equal(summary.pnl_unit, 'points');
          const metrics = summary.metrics as Record<string, number | null>;
          assert.equal(metrics.total_return, null);
          assert.equal(metrics.max_drawdown, null);
          assert.ok(Number.isFinite(metrics.total_points));
          assert.ok(Number.isFinite(metrics.max_drawdown_points));
          assert.ok(
            [...history.entries()]
              .filter(([id]) => id.startsWith('trade'))
              .every(([, trade]) => trade.quantity === 1),
          );
        }
        assert.ok(
          overlays.some((value) =>
            value.levels.some((level) => level.stop_loss === 105),
          ),
        );
        assert.equal(
          overlays.at(-1)?.levels.length,
          0,
          'exit clears protection lines',
        );
        assert.equal(signals[0].chart_time, cutoff + 120);
        await writeFile(
          join(directory, 'checkpoint.json'),
          JSON.stringify(checkpoint),
        );
        await execute(true);
        assert.equal(ready, 2);
        assert.deepEqual(
          orders.map((o) => [o.offset, o.side]),
          points
            ? []
            : [
                ['close', 'long'],
                ['open', 'short'],
                ['close', 'short'],
              ],
        );
        if (!points) {
          assert.equal(orders[1].quantity, perpetual ? 0.023 : 1);
          assert.equal(orders[1].entry_signal, orders[2].entry_signal);
          assert.equal(orders[1].entry_time, orders[2].entry_time);
        }
        assert.equal(
          signals.length,
          1,
          'recovery never replays historical notifications',
        );
        const saved = checkpoint as {
          history_version: number;
          runner: {
            manifest: {
              config: { slippage_ticks: number; participation_rate: number };
              runtime_hash: string;
              checkpoint_version?: number;
              resumed_runtime_hash?: string;
            };
          };
        };
        assert.equal(saved.history_version, 3);
        assert.equal(
          saved.runner.manifest.config.slippage_ticks,
          settings.slippage_ticks,
        );
        assert.equal(
          saved.runner.manifest.config.participation_rate,
          settings.participation_rate,
        );
        if (perpetual) {
          const trades = [...history.entries()]
            .filter(([id]) => id.startsWith('trade'))
            .map(([, value]) => value);
          assert.deepEqual(
            trades.map((t) => [t.quantity, t.leverage]),
            [
              [0.023, 5],
              [0.023, 3],
            ],
          );
          assert.ok(Math.abs(Number(trades[0].funding) + 0.0023) < 1e-10);
          return;
        }
        const upgraded = structuredClone(saved);
        delete upgraded.runner.manifest.checkpoint_version;
        upgraded.runner.manifest.runtime_hash =
          '91acc1838741c0d91ba3c29603785d8109d176d44a0d444a124eff4d6eeaef10';
        const beforeUpgrade = [...history.entries()];
        await writeFile(
          join(directory, 'checkpoint.json'),
          JSON.stringify(upgraded),
        );
        await execute(true);
        assert.equal(
          ready,
          3,
          'service startup automatically resumes the deployed legacy SDK',
        );
        assert.equal(
          signals.length,
          1,
          'SDK upgrade must not repeat notifications',
        );
        assert.deepEqual([...history.entries()], beforeUpgrade);
        const upgradedManifest = (checkpoint as typeof saved).runner.manifest;
        assert.equal(upgradedManifest.checkpoint_version, 1);
        assert.equal(
          upgradedManifest.runtime_hash,
          saved.runner.manifest.runtime_hash,
        );
        assert.equal(
          upgradedManifest.resumed_runtime_hash,
          upgraded.runner.manifest.runtime_hash,
        );
        // Old checkpoints need a fresh replay under the corrected SDK. Do not
        // bypass compatibility checks to reuse an incompatible runner state.
        const legacy = structuredClone(saved);
        legacy.history_version = 2;
        legacy.runner.manifest.runtime_hash = 'previous-sdk';
        const priorHistory = [...history.entries()];
        const priorMetrics = summaries.at(-1)?.metrics;
        await writeFile(
          join(directory, 'checkpoint.json'),
          JSON.stringify(legacy),
        );
        await execute(true);
        assert.equal(ready, 4);
        assert.equal(
          signals.length,
          1,
          'legacy replay does not send historical notifications',
        );
        assert.deepEqual(
          [...history.entries()],
          priorHistory,
          'legacy replay reuses stable record IDs',
        );
        assert.deepEqual(summaries.at(-1)?.metrics, priorMetrics);
        assert.equal((checkpoint as typeof saved).history_version, 3);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

test(
  'real ClickHouse: owner isolation, bounded configuration, concurrent leases, checkpoint fencing and signal deduplication',
  { skip: process.env.QUANT_SIGNAL_INTEGRATION !== '1', timeout: 60000 },
  async () => {
    const database = `signal_test_${randomUUID().replaceAll('-', '')}`;
    const store = new MonitorStore(
      {
        clickhouseUrl: 'http://127.0.0.1:18124',
        clickhouseDatabase: database,
        clickhouseUser: 'test',
        clickhousePassword: 'test-only-local',
      } as QuantConfig,
      'service-a',
    );
    await store.request(`CREATE DATABASE ${database}`);
    try {
      await store.initialize();
      const records = new StrategyStore({
        clickhouseUrl: 'http://127.0.0.1:18124',
        clickhouseDatabase: database,
        clickhouseUser: 'test',
        clickhousePassword: 'test-only-local',
      } as QuantConfig);
      await records.initialize();
      const strategy = await records.save('alice', {
        name: 'history scope',
        description: '',
        enabled: true,
        draft: { source: 'class Test: pass', parameters: {} },
      });
      const { version } = await records.publish(
        'alice',
        strategy.id,
        strategy.revision,
        '',
      );
      const historyConfig = input(version.id, actual);
      const historyRows = Array.from({ length: 36 }, (_, i) => ({
        id: randomUUID(),
        strategy_id: strategy.id,
        version_id: i === 0 ? version.id : randomUUID(),
        engine: 'tqsdk',
        config: historyConfig,
        created_at: new Date((start + i) * 1000).toISOString(),
        status: 'completed',
      }));
      await records.request(
        `INSERT INTO ${database}.quant_strategy_runs FORMAT JSONEachRow`,
        {},
        historyRows
          .map((value) =>
            JSON.stringify({
              id: value.id,
              userId: 'alice',
              revision: 1,
              payload: JSON.stringify(value),
            }),
          )
          .join('\n'),
      );
      const selectedHistory = await records.runs(
        'alice',
        strategy.id,
        undefined,
        'backtest',
        {
          engine: 'tqsdk',
          config: {
            ...historyConfig,
            warmup_days: 7,
            events: { entry: true, exit: true },
          },
        },
      );
      assert.deepEqual(
        selectedHistory.map((row) => row.id),
        [historyRows[0].id],
        'filter happens before the 30-record page limit',
      );
      assert.equal((await records.runs('bob', strategy.id)).length, 30);
      const row = await store.create('alice', 'strategy', 1, 'tqsdk', config());
      assert.equal(row.status, 'starting');
      assert.equal((await store.list('bob')).length, 0);
      await assert.rejects(store.get(row.id, 'bob'), /MONITOR_NOT_FOUND/);
      assert.equal(await store.acquire(row.id, 'fresh-schema'), true);
      assert.equal(
        await store.heartbeat(
          row.id,
          'fresh-schema',
          'paused',
          '',
          undefined,
          true,
        ),
        true,
      );
      // Production can retain this legacy column after checkpoints moved to a
      // separate table. Both leasing and renewal must tolerate the old layout.
      await store.request(
        `ALTER TABLE ${database}.quant_signal_runtime ADD COLUMN checkpoint String AFTER message`,
      );
      const leases = await Promise.all([
        store.acquire(row.id, 'worker-a'),
        store.acquire(row.id, 'worker-b'),
      ]);
      assert.equal(leases.filter(Boolean).length, 1);
      const owner = leases[0] ? 'worker-a' : 'worker-b',
        other = leases[0] ? 'worker-b' : 'worker-a';
      const checkpoint = JSON.stringify({ state: '预热'.repeat(500000) });
      assert.equal(
        await store.heartbeat(row.id, owner, 'running', '监听中', checkpoint),
        true,
      );
      const slowWriter = store
        .execute('SELECT sleep(2)', {}, undefined, `signal-monitor:${row.id}`)
        .then(() => 'writer');
      await new Promise((resolve) => setTimeout(resolve, 100));
      const renewal = store
        .heartbeat(row.id, owner, 'running', '监听中')
        .then((renewed) => {
          assert.equal(renewed, true);
          return 'renewal';
        });
      assert.equal(
        await Promise.race([slowWriter, renewal]),
        'renewal',
        'large history/checkpoint writes must not block lease renewal',
      );
      await slowWriter;
      const overlay = { updated_at: start, levels: [] };
      assert.equal(await store.saveOverlay(row.id, owner, overlay), true);
      assert.deepEqual(await store.overlay(row.id), overlay);
      assert.equal(
        await store.saveOverlay(row.id, other, {
          updated_at: start + 1,
          levels: [],
        }),
        false,
      );
      assert.deepEqual(await store.overlay(row.id), overlay);
      assert.equal((await store.runtime(row.id))?.checkpoint, '');
      assert.equal((await store.runtime(row.id, true))?.checkpoint, checkpoint);
      assert.equal(
        await store.heartbeat(row.id, other, 'running', '', checkpoint),
        false,
      );
      assert.equal(
        await store.heartbeat(row.id, owner, 'paused', '暂停', undefined, true),
        true,
      );
      assert.equal(await store.acquire(row.id, other), true);
      assert.equal(
        await store.heartbeat(
          row.id,
          owner,
          'running',
          '',
          JSON.stringify({ stale: true }),
        ),
        false,
      );
      assert.equal((await store.runtime(row.id, true))?.checkpoint, checkpoint);
      const signal = {
        id: 'event-a',
        monitor_id: row.id,
        type: 'entry' as const,
        side: 'long' as const,
        symbol: actual,
        time: start,
        price: 100,
        reason: '入场',
      };
      await Promise.all([
        store.signal('alice', signal, other),
        store.signal('alice', signal, other),
      ]);
      assert.equal((await store.signals('alice', row.id)).length, 1);
      await assert.rejects(store.signals('bob', row.id), /MONITOR_NOT_FOUND/);
      const edits = await Promise.allSettled([
        store.update('alice', row.id, 1, false),
        store.update('alice', row.id, 1, false),
      ]);
      assert.equal(
        edits.filter((result) => result.status === 'fulfilled').length,
        1,
      );
      const muted = await store.update('alice', row.id, 2, true, false, {
        notifications_enabled: false,
        notifications: {
          channels: {
            toast: { enabled: true },
            future: { enabled: false, option: 'saved' },
          },
        },
      });
      assert.equal(muted.enabled, true);
      assert.equal(
        (await store.get(row.id, 'alice')).notifications_enabled,
        false,
      );
      assert.equal(
        (await store.get(row.id, 'alice')).notifications?.channels.future
          .option,
        'saved',
      );
      const batch = {
        records: Array.from({ length: 65 }, (_, index) => ({
          kind: 'trade' as const,
          id: `trade-${index}`,
          time: start + Math.floor(index / 2),
          payload: {
            id: `trade-${index}`,
            entry_time: start + Math.floor(index / 2) - 2,
            exit_time: start + Math.floor(index / 2),
            risk_levels: [
              { id: 'saved-risk', stop_loss: 99, take_profit: 105 },
            ],
          },
        })),
      };
      await store.history.save(row.id, other, batch);
      await store.history.save(row.id, other, batch);
      const first = await store.history.read(row.id);
      assert.equal(first.trades.length, 50);
      assert.ok(first.next);
      const second = await store.history.read(row.id, first.next!);
      assert.equal(second.trades.length, 15);
      assert.equal(
        new Set([...first.trades, ...second.trades].map((t) => t.id)).size,
        65,
      );
      await store.history.save(row.id, other, {
        records: [
          {
            kind: 'summary',
            id: 'summary',
            time: start + 25,
            payload: {
              open_trades: [
                {
                  id: 'open-in-range',
                  status: 'open',
                  entry_time: start + 19,
                  observed_until: start + 25,
                },
                {
                  id: 'open-outside',
                  status: 'open',
                  entry_time: start + 10,
                  observed_until: start + 18,
                },
              ],
            },
          },
        ],
      });
      const chart = await store.history.chart(row.id, {
        from: start + 20,
        to: start + 21,
      });
      assert.equal(
        chart.trades.length,
        7,
        'range includes overlapping holdings and current open positions',
      );
      assert.equal(chart.trades_truncated, false);
      assert.ok(chart.trades.find((t) => t.id === 'open-in-range'));
      assert.equal(chart.trades[0].risk_levels?.[0].stop_loss, 99);
      await store.history.save(row.id, other, {
        records: Array.from({ length: 55 }, (_, index) => ({
          kind: 'signal' as const,
          id: `signal-${index}`,
          time: start + index,
          payload: { ...signal, id: `signal-${index}`, time: start + index },
        })),
      });
      const signalFirst = await store.history.read(row.id);
      assert.equal(signalFirst.signals.length, 50);
      assert.ok(signalFirst.signals_next);
      const signalOlder = await store.history.read(
        row.id,
        undefined,
        signalFirst.signals_next!,
      );
      assert.equal(signalOlder.signals.length, 6);
      assert.equal(
        new Set(
          [...signalFirst.signals, ...signalOlder.signals].map((row) => row.id),
        ).size,
        56,
      );
      await assert.rejects(
        store.history.read(row.id, 'invalid'),
        /INVALID_MONITOR_CONFIG/,
      );
      await assert.rejects(store.history.save(row.id, owner, batch), /租约/);
      const removed = await store.update(
        'alice',
        row.id,
        muted.revision,
        false,
        true,
      );
      assert.equal(await store.acquire(row.id, other), false);
      assert.equal(
        await store.heartbeat(row.id, other, 'running', '', 'late checkpoint'),
        false,
      );
      assert.equal(await store.saveOverlay(row.id, other, overlay), false);
      await assert.rejects(store.history.save(row.id, other, batch), /租约/);
      await assert.rejects(store.signal('alice', signal, other), /租约/);
      for (const table of [
        'quant_signal_history',
        'quant_signal_events',
        'quant_signal_runtime',
        'quant_signal_checkpoints',
        'quant_signal_overlays',
      ]) {
        const [count] = await store.rows<{ count: string }>(
          `SELECT count() AS count FROM ${database}.${table}`,
        );
        assert.equal(Number(count.count), 0, table + ' must be cleared');
      }
      await store.update('alice', row.id, removed.revision, false, true);
      assert.equal(
        (await records.runs('alice', strategy.id)).length,
        30,
        'normal backtests remain independent',
      );
      const readded = await store.create(
        'alice',
        'strategy',
        1,
        'tqsdk',
        config(),
      );
      assert.notEqual(readded.id, row.id);
      assert.equal((await store.history.read(readded.id)).summary, null);
      assert.equal((await store.history.read(readded.id)).trades.length, 0);
      assert.equal(await store.runtime(readded.id, true), undefined);
      const creates = await Promise.allSettled(
        Array.from({ length: 9 }, () =>
          store.create('alice', 'strategy', 1, 'tqsdk', config()),
        ),
      );
      assert.equal(
        creates.filter((result) => result.status === 'fulfilled').length,
        7,
      );
      assert.equal((await store.list('alice')).length, 8);
      assert.equal(await store.acquire(readded.id, 'old-run'), true);
      await store.heartbeat(
        readded.id,
        'old-run',
        'running',
        '',
        'old checkpoint',
      );
      await store.history.save(readded.id, 'old-run', batch);
      const edit = () =>
        store.update(
          'alice',
          readded.id,
          readded.revision,
          true,
          false,
          {},
          {
            duration: 300,
            parameters: { fast: 1 },
          },
        );
      const editsAtLimit = await Promise.allSettled([edit(), edit()]);
      const [success] = editsAtLimit.filter(
        (result) => result.status === 'fulfilled',
      );
      assert.equal(
        editsAtLimit.filter((result) => result.status === 'rejected').length,
        1,
      );
      const next = success.value;
      assert.equal(next.attachment_id, readded.id);
      assert.notEqual(next.id, readded.id);
      assert.equal(next.config.version_id, readded.config.version_id);
      assert.equal(next.config.duration, 300);
      assert.deepEqual(next.config.parameters, { fast: 1 });
      assert.equal((await store.list('alice')).length, 8);
      assert.equal(await store.acquire(readded.id, 'late-worker'), false);
      assert.equal(
        await store.heartbeat(readded.id, 'old-run', 'running', '', 'stale'),
        false,
      );
      await assert.rejects(
        store.history.save(readded.id, 'old-run', batch),
        /租约/,
      );
      assert.equal(await store.acquire(next.id, 'new-run'), true);
      assert.equal((await store.runtime(next.id, true))?.checkpoint, '');
      assert.deepEqual((await store.history.read(next.id)).trades, []);
      await store.history.save(next.id, 'new-run', batch);
      await store.cleanupDeleted();
      assert.equal((await store.history.read(readded.id)).trades.length, 0);
      assert.equal((await store.history.read(next.id)).trades.length, 50);
    } finally {
      await store.request(`DROP DATABASE ${database}`);
    }
  },
);

test('host notification channels deduplicate per owner and Service Worker shows the strategy signal only to that account', async () => {
  const records: NotificationRecord[] = [];
  let pushes = 0;
  const service = new NotificationService(
    {
      async put(record: NotificationRecord) {
        if (
          records.some(
            (item) => item.notification.id === record.notification.id,
          )
        )
          return false;
        records.push(record);
        return true;
      },
      async recipients() {
        return [{}];
      },
    } as unknown as NotificationStore,
    {
      publicKey: 'test',
      async send() {
        pushes++;
      },
    },
  );
  const input = {
    userId: 'alice',
    eventId: 'same-event',
    title: '策略 · 多头入场信号',
    body: 'CFFEX.IM2611 · 参考价 8000',
    url: '/plugins/vibe-quant/strategies?strategy=test',
    toast: false,
    desktop: true,
  };
  await service.publishPlugin('vibe-quant', input);
  await service.publishPlugin('vibe-quant', input);
  await service.publishPlugin('vibe-quant', {
    ...input,
    userId: 'bob',
    toast: true,
    desktop: false,
  });
  await service.publishPlugin('vibe-quant', {
    ...input,
    eventId: 'off',
    toast: false,
    desktop: false,
  });
  assert.equal(records.length, 2);
  await service.publishPlugin('vibe-quant', {
    ...input,
    eventId: 'sound-only',
    toast: false,
    desktop: false,
    sound: 'entry',
  });
  const audible = records.at(-1)!.notification;
  assert.ok('kind' in audible);
  assert.equal(audible.sound, 'entry');
  assert.equal(audible.toast, false);
  assert.equal(records.length, 3);
  await service.settled();
  assert.equal(pushes, 1);
  assert.notEqual(records[0].notification.id, records[1].notification.id);
  await assert.rejects(
    service.publishPlugin('vibe-quant', { ...input, url: '/admin' }),
    /Invalid/,
  );
  const notification = records[0].notification;
  assert.ok('kind' in notification);
  assert.equal(notification.toast, false);
  type WorkerEvent = {
    data: { json: () => unknown };
    waitUntil: (promise: Promise<void>) => void;
  };
  const handlers = new Map<string, (event: WorkerEvent) => void>();
  const shown: unknown[] = [];
  let userId = 'bob';
  runInNewContext(
    await readFile(
      new URL('../../../apps/web/public/notification-sw.js', import.meta.url),
      'utf8',
    ),
    {
      self: {
        addEventListener: (
          name: string,
          handler: (event: WorkerEvent) => void,
        ) => handlers.set(name, handler),
        location: { origin: 'https://app.example.test' },
        registration: {
          showNotification: (title: string, options: unknown) =>
            shown.push({ title, options }),
        },
      },
      URL,
      Date,
      fetch: async () => ({
        ok: true,
        json: async () => ({ userId, notification }),
      }),
    },
  );
  const dispatch = async () => {
    let pending: Promise<void> | undefined;
    handlers.get('push')!({
      data: { json: () => ({ id: notification.id, userId: 'alice' }) },
      waitUntil: (promise) => {
        pending = promise;
      },
    });
    await pending;
  };
  await dispatch();
  assert.equal(shown.length, 0);
  userId = 'alice';
  await dispatch();
  assert.equal(shown.length, 1);
  const displayed = shown[0] as { title: string; options: { body: string } };
  assert.equal(displayed.title, input.title);
  assert.equal(displayed.options.body, input.body);
  await service.close();
});

test('index hints use point simulation while existing instruments keep their execution model', async () => {
  const created: Record<string, unknown>[] = [];
  let wakeups = 0;
  const app = new Hono<PluginHttpEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', 'admin');
    c.set('isAdmin', true);
    await next();
  });
  app.route(
    '/strategies',
    signalRoutes(
      () =>
        ({
          config: { engine: 'tdx' },
          state: {
            instrument: async (_engine: string, symbol: string) =>
              symbol === 'missing'
                ? null
                : {
                    symbol,
                    kind: symbol === 'option' ? 'option' : 'stock',
                    expired: symbol === 'expired',
                  },
          },
          records: {
            storedStrategy: async () => ({ enabled: true, status: 'active' }),
            version: async () => ({
              strategy_id: 's1',
              number: 3,
              parameters: { lookback: 19 },
            }),
          },
          monitors: {
            create: async (
              _owner: string,
              _id: string,
              _version: number,
              _engine: string,
              config: Record<string, unknown>,
            ) => {
              created.push(config);
              return { id: 'm1', config };
            },
          },
          wake: () => {
            wakeups++;
          },
        }) as unknown as ReturnType<Parameters<typeof signalRoutes>[0]>,
    ),
  );
  const request = (symbol: string, extra = {}) =>
    app.request('/strategies/s1/monitors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version_id: randomUUID(),
        symbol,
        duration: 60,
        ...extra,
      }),
    });
  for (const symbol of ['SSE.000852', 'SZSE.399006']) {
    const response = await request(symbol);
    assert.equal(response.status, 201, await response.text());
    const config = created.at(-1)!;
    assert.equal(config.execution_model, 'points');
    assert.deepEqual(config.parameters, { lookback: 19 });
    assert.equal(config.initial_cash, 1);
    assert.equal((config.rules as { lot_size: number }).lot_size, 1);
    assert.equal((config.rules as { t_plus_one: boolean }).t_plus_one, false);
  }
  assert.equal((await request('SSE.600000')).status, 201);
  assert.equal(
    monitorExecutionModel(created.at(-1)! as { symbol: string }),
    'actual_contract',
  );
  assert.equal(
    monitorExecutionModel({ symbol: 'KQ.m@CFFEX.IM' }),
    'continuous_price',
  );
  for (const symbol of ['missing', 'option', 'expired'])
    assert.equal((await request(symbol)).status, 400);
  assert.equal(
    (await request('SSE.000852', { execution_model: 'actual_contract' }))
      .status,
    400,
  );
  assert.equal(
    (await request('SSE.000852', { execution_model: 'continuous_price' }))
      .status,
    400,
  );
  assert.equal(wakeups, 3);
});

test('point history reads stored index prices without contract Tick reconstruction', async () => {
  let bounds: { rebuildTicks?: boolean } = {};
  const api = strategyDataRoutes(
    () =>
      ({
        config: { engine: 'tdx' },
        state: {
          instrument: async () => ({ symbol: 'SSE.000852', kind: 'stock' }),
        },
        store: {
          bars: async (
            _engine: string,
            _symbol: string,
            _duration: number,
            query: typeof bounds,
          ) => {
            bounds = query;
            return [];
          },
        },
      }) as unknown as ReturnType<Parameters<typeof strategyDataRoutes>[0]>,
  );
  const response = await api.request(
    '/history?symbol=SSE.000852&duration=60&after=1&before=1000&execution_model=points',
  );
  assert.equal(response.status, 200, await response.text());
  assert.equal(bounds.rebuildTicks, false);
});

test('market option replay skips missing historical mappings and resumes at a catalogued future', async () => {
  const config = {
    ...input(randomUUID()),
    option_execution: { mode: 'time_value_third' as const },
  };
  const available = 'CFFEX.IM2612';
  const missing = 'CFFEX.IM2611';
  const store = {
    table: (name: string) => name,
    rows: async (sql: string) =>
      sql.includes('lagInFrame')
        ? [
            { time: config.start + 60, underlying: missing },
            { time: config.start + 120, underlying: available },
          ]
        : [],
    bars: async () => [],
  } as unknown as Parameters<typeof collectSnapshot>[0];
  const state = {
    instrument: async (_engine: string, symbol: string) =>
      symbol === missing
        ? undefined
        : {
            symbol,
            kind: symbol === config.symbol ? 'continuous' : 'future',
            priceTick: 0.2,
          },
  } as unknown as Parameters<typeof collectSnapshot>[1];
  const signal = new AbortController().signal;
  const raw = await collectSnapshot(
    store,
    state,
    'tqsdk',
    config,
    signal,
    true,
  );
  assert.deepEqual(raw.mappings[config.symbol], [
    { time: config.start + 60, underlying: '' },
    { time: config.start + 120, underlying: available },
  ]);
  assert.equal(raw.instruments[missing], undefined);
  assert.equal(raw.instruments[available].kind, 'future');
  await assert.rejects(
    collectSnapshot(store, state, 'tqsdk', config, signal),
    /历史主力映射/,
  );
});

test('Binance monitor and backtest use the same spot/perpetual settings and retain chart attachment', async () => {
  const { parseBacktestConfig } =
    await import('../server/strategies/schema.js');
  const { enqueueBacktest } = await import('../server/strategies/enqueue.js');
  const { PerpetualMinutes } =
    await import('../server/binance/perpetual-minutes.js');
  const { isPerpetual } = await import('../shared.js');
  const app = new Hono<PluginHttpEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', 'alice');
    c.set('isAdmin', true);
    await next();
  });
  const state = {
    instrument: async (_engine: string, symbol: string) => ({
      symbol,
      kind: 'crypto',
      cryptoRules: { step: 0.001, min: 0.001, max: 10, minNotional: 5 },
    }),
  } as unknown as StateStore;
  const market = {
    config: { engine: 'tdx', binanceEnabled: true } as QuantConfig,
    state,
    wake() {},
  };
  app.route(
    '/strategies',
    signalRoutes(() => ({
      ...market,
      records: {
        storedStrategy: async () => ({ enabled: true }),
        version: async () => ({ strategy_id: 's', number: 1, parameters: {} }),
      } as unknown as StrategyStore,
      monitors: {
        create: async (
          _owner: string,
          _id: string,
          _v: number,
          engine: string,
          config: unknown,
        ) => ({ engine, config }),
      } as unknown as MonitorStore,
    })),
  );
  for (const symbol of ['BINANCE.BTCUSDT', 'BINANCE.BTCUSDT-PERP']) {
    const body = {
      ...input(randomUUID(), symbol),
      crypto: { leverage: 5, fee_rate: 0.0004 },
      display_symbol: symbol,
    };
    const response = await app.request('/strategies/s/monitors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 201);
    const monitor = await response.json();
    const config = parseBacktestConfig(body);
    const run = await enqueueBacktest(
      {
        enqueue: async (_user, _id, stored, engine) => ({
          id: 'r',
          engine,
          config: stored,
        }),
      } as StrategyStore,
      market,
      { userId: 'alice', isAdmin: true },
      's',
      config,
    );
    assert.equal(run.engine, 'binance');
    assert.equal(monitor.config.display_engine, 'binance');
    assert.deepEqual(monitor.config.rules, run.config.rules);
    assert.equal(config.rules.margin_rate, isPerpetual(symbol) ? 0.2 : 1);
    assert.equal(config.rules.fees.rate, 0.0004);
    assert.throws(() =>
      parseBacktestConfig({ ...body, execution_model: 'points' }),
    );
    assert.throws(() =>
      parseBacktestConfig({ ...body, backtest_engine: 'tqsdk' }),
    );
  }

  const time = 1735689600;
  const requested: URL[] = [];
  const source = new PerpetualMinutes(async (url) => {
    requested.push(url);
    assert.equal(url.host, 'fapi.binance.com');
    const rows = url.pathname.endsWith('fundingRate')
      ? [
          {
            symbol: 'BTCUSDT',
            fundingTime: time * 1000 + 1,
            fundingRate: '-0.0001',
            markPrice: '100.4',
          },
        ]
      : [
          [time * 1000, '100', '101', '98', '100.4'],
          [(time + 60) * 1000, '101', '102', '100', '101'],
        ];
    return { status: 200, text: JSON.stringify(rows) };
  });
  const symbol = 'BINANCE.BTCUSDT-PERP';
  const bar = {
    symbol,
    time,
    duration: 60,
    open: 100,
    close: 100,
    high: 100,
    low: 100,
    volume: 0.1,
  };
  await source.enrich([bar], time + 60, new AbortController().signal);
  assert.deepEqual(bar, {
    ...bar,
    mark_ohlc: [100, 101, 98, 100.4],
    funding: [[time + 0.001, -0.0001, 100.4]],
  });
  assert.equal(requested.length, 2);
  await assert.rejects(
    source.enrich(
      [{ ...bar, time: time + 120 }],
      time + 180,
      new AbortController().signal,
    ),
    /缺少标记价格/,
  );
});
