import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { PluginContext } from '@app/plugin-sdk/server';
import type {
  Bar,
  Instrument,
  OrderBook,
  Quote,
  SyncStatus,
  Tick,
} from '../shared.js';
import type { QuantConfig } from './config.js';
import { MarketStore } from './clickhouse.js';
import { BarFeed } from './bar-stream.js';
import { StateStore } from './state-store.js';
import { ensurePython } from './python.js';
import type { MarketBatch } from './sdk/feed.js';
import type { ProductSyncStore } from './product-sync/store.js';
import type { ProductSyncResult } from '../product-sync-types.js';
import type {
  TradeMinute,
  OptionChain,
  TradeHistory,
} from './binance/indicators.js';

type SubscriptionPlan = {
  symbols: string[];
  paper: string[];
  products: Record<string, number>;
  references: string[];
  barTimes?: Record<string, Record<string, number>>;
  tradeMinutes?: Record<string, TradeMinute>;
  tradeHistory?: Record<string, TradeHistory>;
  optionTimes?: Record<string, number>;
};

type Event =
  | { type: 'catalog'; instruments: Instrument[] }
  | { type: 'catalog_complete'; symbols: string[]; day: string }
  | {
      type: 'data';
      quotes: Quote[];
      bars: Bar[];
      sourceEventAtMs?: number;
      orderBooks?: OrderBook[];
      ticks?: Tick[];
      tradeMinutes?: TradeMinute[];
      optionChains?: OptionChain[];
      progress?: ProductSyncResult[];
    }
  | {
      type: 'status';
      state: SyncStatus['state'];
      message: string;
      active: number;
    };

function indicatorRows(event: Extract<Event, { type: 'data' }>) {
  return (
    (event.tradeMinutes ?? []).reduce((n, r) => n + 1 + r.prices.length, 0) +
    (event.optionChains ?? []).reduce((n, r) => n + 1 + r.chain.length, 0)
  );
}

export class SyncWorker {
  private readonly instanceId = randomUUID();
  private controller?: AbortController;
  private task?: Promise<void>;
  private child?: ChildProcessWithoutNullStreams;
  private pending: Event[] = [];
  private pendingRows = 0;
  private fingerprint = '';
  private restartAfter = 0;
  private lastOutputAt = 0;
  private pythonPath?: string;
  private catalogDay = '';
  private requested = new Set<string>();
  private childDay = '';
  private status: SyncStatus;
  private tickChecks = new Map<
    string,
    { tradingDay: string; nextCheck: number }
  >();
  constructor(
    private readonly context: PluginContext,
    readonly config: QuantConfig,
    readonly store: MarketStore,
    readonly state: StateStore,
    private readonly preparePython = (signal: AbortSignal) =>
      ensurePython(context.runtime, signal),
    private readonly onMarketData?: (batch: MarketBatch) => void,
    private readonly products?: ProductSyncStore,
  ) {
    this.status = {
      engine: config.engine,
      state: 'starting',
      message: '正在连接行情引擎',
      updatedAt: null,
      lastWriteAt: null,
      lastReceivedAt: null,
      clickhouseReadOnly: config.clickhouseReadOnly,
      subscriptions: 0,
      active: 0,
      catalogCount: 0,
      beforeOpenMinutes: config.beforeOpenMinutes,
      afterCloseMinutes: config.afterCloseMinutes,
    };
  }
  readonly barFeed = new BarFeed();
  collecting = false;

  pendingBars(symbol: string) {
    const rows: Bar[] = [];
    for (const event of this.pending)
      if (event.type === 'data')
        for (const row of event.bars) if (row.symbol === symbol) rows.push(row);
    return rows;
  }

  getStatus(): SyncStatus {
    return { ...this.status };
  }
  start() {
    this.controller = new AbortController();
    this.task = this.run(this.controller.signal).catch(() => {
      this.status.state = 'error';
      this.status.message = '同步进程退出，请重新启用插件';
    });
  }
  async stop() {
    this.collecting = false;
    this.barFeed.close();
    this.controller?.abort();
    await this.stopChild();
    await this.task;
    this.task = undefined;
  }
  private async stopChild() {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdout.resume();
    const closed = new Promise<void>((resolve) =>
      child.once('close', () => resolve()),
    );
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await closed;
    clearTimeout(timer);
  }
  private launch(plan: SubscriptionPlan, day: string) {
    const worker = resolve(
      this.context.runtime.paths.pluginRoot,
      'worker/main.py',
    );
    if (!this.pythonPath) throw new Error('PYTHON_NOT_READY');
    const child = spawn(this.pythonPath, ['-u', worker], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
    });
    this.child = child;
    this.childDay = day;
    this.lastOutputAt = Date.now();
    const catalogSymbols = new Set<string>();
    this.status.state = 'starting';
    this.status.message = '正在连接行情引擎并加载合约目录';
    // Credentials are delivered over stdin, never command-line arguments or application logs.
    const config =
      this.config.engine === 'binance'
        ? {
            engine: 'binance',
            binanceProxyUrl: this.config.binanceProxyUrl,
            historyBars: this.config.historyBars,
            tradeHistoryBars: this.config.clickhouseReadOnly
              ? Math.min(180, this.config.historyBars)
              : this.config.historyBars,
            pollSeconds: this.config.pollSeconds,
          }
        : {
            ...this.config,
            clickhousePassword: undefined,
            binanceProxyUrl: undefined,
          };
    child.stdin.on('error', () => {});
    const liveControl =
      this.config.engine === 'tqsdk' || this.config.engine === 'binance';
    child.stdin.write(
      JSON.stringify({
        ...config,
        ...plan,
        liveControl,
        loadCatalog: day !== this.catalogDay,
      }) + '\n',
    );
    if (!liveControl) child.stdin.end();
    child.stderr.resume(); // SDK logs may contain credentials; status events provide sanitized failures.
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (this.child !== child) return;
      this.lastOutputAt = Date.now();
      try {
        const event = JSON.parse(line) as Event;
        if (event.type === 'catalog_complete') {
          this.pending.push({
            type: 'catalog_complete',
            symbols: [...catalogSymbols],
            day,
          });
          return;
        }
        if (event.type === 'status') {
          this.status = {
            ...this.status,
            state: event.state,
            message: event.message.slice(0, 500),
            active: event.active,
          };
          return;
        }
        if (event.type !== 'catalog' && event.type !== 'data') return;
        if (event.type === 'data') {
          this.store.observeQuotes(this.config.engine, event.quotes);
          this.onMarketData?.(event);
        }
        if (event.type === 'catalog')
          for (const item of event.instruments) catalogSymbols.add(item.symbol);
        const count =
          event.type === 'catalog'
            ? event.instruments.length
            : event.quotes.length +
              event.bars.length +
              (event.orderBooks?.length ?? 0) +
              (event.ticks?.length ?? 0) +
              indicatorRows(event);
        this.pending.push(event);
        this.pendingRows += count;
        if (event.type === 'data')
          this.barFeed.publish(event.bars, event.sourceEventAtMs);
        // Backpressure bounds memory while retaining the queued batch for retries.
        if (this.pendingRows >= 50_000) child.stdout.pause();
      } catch {
        this.status.state = 'error';
        this.status.message = '行情进程输出格式错误';
      }
    });
    child.on('error', () => {
      this.status.state = 'error';
      this.status.message = '无法启动 Python，请检查可执行路径与依赖';
    });
    child.on('close', (code) => {
      lines.close();
      if (this.child !== child) return;
      this.child = undefined;
      if (this.config.engine === 'tqsdk' && code === 75) {
        this.restartAfter = 0;
        return;
      }
      this.restartAfter = Date.now() + 30_000;
      this.status.state = 'error';
      if (
        !this.status.message.includes('失败') &&
        !this.status.message.includes('权限')
      )
        this.status.message =
          '行情进程已退出，30 秒后重连；请检查引擎参数与 Python 依赖';
    });
  }
  private async saveStatus() {
    this.status.updatedAt = new Date().toISOString();
    await this.state.saveStatus(this.instanceId, this.status);
  }
  private async renewLease() {
    if (
      !this.config.clickhouseReadOnly &&
      !(await this.state.acquireLease(this.config.engine, this.instanceId))
    )
      throw new Error('WRITER_LEASE_LOST');
  }
  private async prepare(signal: AbortSignal) {
    this.status.state = 'starting';
    this.status.message =
      '正在准备插件专属 Python 环境，首次安装可能需要几分钟';
    await this.saveStatus();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    let heartbeat: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (heartbeat) return;
      heartbeat = this.renewLease()
        .then(() => this.saveStatus())
        .catch(abort)
        .finally(() => {
          heartbeat = undefined;
        });
    }, 5000);
    try {
      this.pythonPath = await this.preparePython(controller.signal);
      controller.signal.throwIfAborted();
    } finally {
      clearInterval(timer);
      await heartbeat;
      signal.removeEventListener('abort', abort);
    }
  }
  private async flush() {
    const count = this.pending.length;
    if (!count) return;
    const batch = this.pending.slice(0, count);
    const quotes: Quote[] = [];
    const orderBooks: OrderBook[] = [];
    const bars = new Map<string, Bar>();
    const ticks = new Map<string, Tick>();
    const tradeMinutes = new Map<string, TradeMinute>();
    const optionChains: OptionChain[] = [];
    const progress = new Map<string, ProductSyncResult>();
    for (const event of batch) {
      if (event.type === 'catalog') {
        await this.state.saveCatalog(this.config.engine, event.instruments);
      } else if (event.type === 'catalog_complete') {
        await this.state.completeCatalog(
          this.config.engine,
          event.symbols,
          event.day,
        );
        this.catalogDay = event.day;
      } else if (event.type === 'data') {
        for (const row of event.progress ?? []) {
          const prior = progress.get(row.symbol);
          progress.set(
            row.symbol,
            prior?.firstBarAt && row.firstBarAt
              ? {
                  ...row,
                  firstBarAt: Math.min(prior.firstBarAt, row.firstBarAt),
                }
              : row,
          );
        }
        quotes.push(...event.quotes);
        for (const row of event.tradeMinutes ?? [])
          tradeMinutes.set(row.symbol + ':' + row.time, row);
        optionChains.push(...(event.optionChains ?? []));
        orderBooks.push(...(event.orderBooks ?? []));
        for (const bar of event.bars)
          bars.set(`${bar.symbol}:${bar.duration}:${bar.time}`, bar);
        for (const tick of event.ticks ?? [])
          ticks.set(
            `${tick.symbol}:${tick.tradingDay}:${tick.timeNs}:${tick.tickId}`,
            tick,
          );
      }
    }
    await this.store.write(
      this.config.engine,
      quotes,
      [...bars.values()],
      orderBooks,
      this.instanceId,
      [...ticks.values()],
      [...tradeMinutes.values()],
      optionChains,
    );
    if (!this.config.clickhouseReadOnly) {
      // Advance only after every corresponding candle passed the writer lease fence.
      if (progress.size) {
        const results = [...progress.values()];
        for (let i = 0; i < results.length; i += 200)
          await this.products!.record(
            this.config.engine,
            this.instanceId,
            results.slice(i, i + 200),
          );
      }
      for (const tick of ticks.values()) {
        const previous = this.tickChecks.get(tick.symbol);
        if (!previous || tick.tradingDay > previous.tradingDay)
          this.tickChecks.set(tick.symbol, {
            tradingDay: tick.tradingDay,
            nextCheck: 0,
          });
      }
      // Retain only bounded latest-contract diagnostics across watchlist changes.
      while (this.tickChecks.size > this.config.maxSubscriptions * 2)
        this.tickChecks.delete(this.tickChecks.keys().next().value!);
    }
    if (
      quotes.length ||
      bars.size ||
      orderBooks.length ||
      ticks.size ||
      tradeMinutes.size ||
      optionChains.length
    ) {
      this.status.lastReceivedAt = new Date().toISOString();
      if (!this.config.clickhouseReadOnly)
        this.status.lastWriteAt = this.status.lastReceivedAt;
    }
    this.pending.splice(0, count);
    this.pendingRows = this.pending.reduce(
      (total, event) =>
        total +
        (event.type === 'catalog'
          ? event.instruments.length
          : event.type === 'data'
            ? event.quotes.length +
              event.bars.length +
              (event.orderBooks?.length ?? 0) +
              (event.ticks?.length ?? 0) +
              indicatorRows(event)
            : 0),
      0,
    );
    if (this.pendingRows < 50_000) this.child?.stdout.resume();
  }
  private async checkTickVolumes() {
    if (this.config.clickhouseReadOnly || this.config.engine !== 'tqsdk')
      return;
    // One symbol per processing cycle keeps large watchlists from blocking ingestion.
    const entry = [...this.tickChecks].find(
      ([, check]) => check.nextCheck <= Date.now(),
    );
    if (!entry) return;
    const [symbol, check] = entry;
    check.nextCheck = Date.now() + 60_000;
    // Move it to the tail so a slow validation cannot starve later symbols.
    this.tickChecks.delete(symbol);
    this.tickChecks.set(symbol, check);
    try {
      const result = await this.store.validateTickVolumes(
        this.config.engine,
        symbol,
        check.tradingDay,
      );
      this.status.tickValidation = [
        ...(this.status.tickValidation ?? []).filter(
          (item) => item.symbol !== symbol && this.tickChecks.has(item.symbol),
        ),
        result,
      ];
      this.status.tickValidationError = null;
    } catch {
      // Data is already committed; a diagnostic failure must not replay/restart collection.
      this.status.tickValidationError = 'Tick 成交量校验暂不可用，稍后重试';
    }
  }
  private async run(signal: AbortSignal) {
    let leader = false;
    try {
      while (!signal.aborted) {
        try {
          await this.context.assertEnabled();
          leader = this.config.clickhouseReadOnly
            ? !['tqsdk', 'binance'].includes(this.config.engine) ||
              !(await this.state.hasWriter(this.config.engine))
            : await this.state.acquireLease(
                this.config.engine,
                this.instanceId,
              );
          this.collecting = leader;
          if (leader) {
            if (!this.pythonPath) await this.prepare(signal);
            await this.flush();
            await this.checkTickVolumes();
            const tq = this.config.engine === 'tqsdk';
            const binance = this.config.engine === 'binance';
            const liveControl = tq || binance;
            const [{ symbols, paper }, targets, references] = await Promise.all(
              [
                this.state.subscriptionPlan(this.config.engine),
                tq ? this.products?.liveTargets() : undefined,
                tq ? this.products?.previewSymbols() : undefined,
              ],
            );
            if (symbols.length + paper.length > this.config.maxSubscriptions)
              throw new Error('SUBSCRIPTION_LIMIT');
            const plan: SubscriptionPlan = {
              symbols,
              paper,
              products: Object.fromEntries(targets ?? []),
              references: references ?? [],
            };
            const autoSymbols = Object.keys(plan.products);

            const tradingDate = new Date().toLocaleDateString('sv-SE', {
              timeZone: 'Asia/Shanghai',
            });
            const fingerprint = JSON.stringify([
              symbols,
              paper,
              autoSymbols,
              plan.references,
            ]);
            if (
              this.config.clickhouseReadOnly ||
              fingerprint !== this.fingerprint
            )
              this.store.retainSymbols(this.config.engine, [
                ...symbols,
                ...paper,
                ...autoSymbols,
                ...plan.references,
              ]);
            if (
              this.child &&
              (this.childDay !== tradingDate ||
                (!liveControl && fingerprint !== this.fingerprint))
            ) {
              await this.stopChild();
              this.restartAfter = 0;
            }
            if (binance && (!this.child || fingerprint !== this.fingerprint)) {
              const next = new Set([...symbols, ...paper]);
              const added = [...next].filter(
                (s) => !this.child || !this.requested.has(s),
              );
              plan.barTimes = await this.store.latestBarTimes(
                this.config.engine,
                added,
              );
              Object.assign(
                plan,
                await this.store.binanceIndicators.seeds(
                  added,
                  this.config.historyBars,
                ),
              );
              this.requested = next;
            }
            if (liveControl && this.child && fingerprint !== this.fingerprint)
              this.child.stdin.write(JSON.stringify(plan) + '\n');
            this.fingerprint = fingerprint;
            if (
              this.child &&
              Date.now() - this.lastOutputAt > 180_000 &&
              this.pendingRows < 50_000
            ) {
              await this.stopChild();
              this.status.state = 'error';
              this.status.message = '行情进程心跳超时，正在重连';
            }
            if (
              !signal.aborted &&
              !this.child &&
              Date.now() >= this.restartAfter
            ) {
              if (liveControl && !binance && this.catalogDay !== tradingDate)
                this.catalogDay =
                  (await this.state.catalogDay(this.config.engine)) ?? '';
              if (!signal.aborted) this.launch(plan, tradingDate);
            }
            this.status.subscriptions = new Set([
              ...symbols,
              ...paper,
              ...autoSymbols,
              ...plan.references,
            ]).size;
            this.status.catalogCount = await this.state.catalogCount(
              this.config.engine,
            );
            await this.saveStatus();
          } else {
            this.barFeed.close();
            await this.stopChild();
            this.store.clearLive(this.config.engine);
            this.status.state = 'standby';
            this.status.message = '共享 ClickHouse 的另一服务正在写入行情';
            this.status.active = 0;
            await this.saveStatus();
          }
        } catch {
          this.collecting = false;
          this.barFeed.close();
          this.store.clearLive(this.config.engine);
          this.status.state = 'error';
          this.status.message = this.pythonPath
            ? '行情处理失败，保留待处理批次并重试'
            : 'Python 环境准备失败，请检查宿主 Python 3.9+、venv 及依赖下载网络；30 秒后重试';
          if (leader) {
            try {
              await this.saveStatus();
            } catch {
              /* Database outage is shown as a stale heartbeat by readers. */
            }
          }
          await this.stopChild();
          if (leader && !this.config.clickhouseReadOnly) {
            await this.state
              .releaseLease(this.config.engine, this.instanceId)
              .catch(() => {});
          }
          leader = false;
          if (!this.pythonPath)
            await delay(30_000, undefined, { signal }).catch(() => {});
        }
        await delay(this.config.flushSeconds * 1000, undefined, {
          signal,
        }).catch(() => {});
      }
    } finally {
      this.collecting = false;
      this.barFeed.close();
      await this.stopChild();
      try {
        await this.flush();
      } catch {
        /* Last uncommitted updates are recovered by bounded history on restart. */
      }
      if (leader && !this.config.clickhouseReadOnly)
        await this.state
          .releaseLease(this.config.engine, this.instanceId)
          .catch(() => {});
    }
  }
}
