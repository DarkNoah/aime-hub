import { factorMarket, factorRequirements } from '../../factor-types.js';
import { marketDayOffset } from '../../shared.js';
import { marketEngine } from '../market-engines.js';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginContext } from '@app/plugin-sdk/server';
import type {
  FactorAnalysis,
  FactorAnalysisInput,
  FactorReport,
} from '../../factor-types.js';
import type { Bar } from '../../shared.js';
import type { MarketStore } from '../clickhouse.js';
import type { StateStore } from '../state-store.js';
import type { QuantConfig } from '../config.js';
import { ensurePython } from '../python.js';
import { runPython } from '../strategies/runner.js';
import { sha256 } from '../strategies/sources.js';
import { FactorError } from './schema.js';
import type { FactorStore } from './store.js';
import { writeFactorBundle } from './bundle.js';

export class FactorService {
  private active = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  constructor(
    private context: PluginContext,
    private records: FactorStore,
    private market: {
      store: MarketStore;
      state: StateStore;
      config: QuantConfig;
    },
    private python = ensurePython,
  ) {}

  async stop() {
    const tasks = [...this.active.values()];
    for (const task of tasks) task.controller.abort();
    await Promise.allSettled(tasks.map((task) => task.done));
  }

  private async isolated<T>(
    signal: AbortSignal,
    operation: (
      directory: string,
      python: string,
      signal: AbortSignal,
    ) => Promise<T>,
  ) {
    if (this.active.size >= 2)
      throw new FactorError('已有两个因子任务正在执行，请稍后重试', 429);
    const id = randomUUID();
    const controller = new AbortController();
    let complete!: () => void;
    const done = new Promise<void>((resolve) => {
      complete = resolve;
    });
    this.active.set(id, { controller, done });
    const abort = AbortSignal.any([
      signal,
      controller.signal,
      AbortSignal.timeout(600_000),
    ]);
    let directory: string | undefined;
    try {
      abort.throwIfAborted();
      const root = join(
        await this.context.runtime.ensureWorkspace(),
        'factor-runs',
      );
      await mkdir(root, { recursive: true, mode: 0o700 });
      directory = await mkdtemp(join(root, 'run-'));
      const python = await this.python(this.context.runtime, abort);
      return await operation(directory, python, abort);
    } finally {
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } finally {
        this.active.delete(id);
        complete();
      }
    }
  }

  async validate(
    source: string,
    parameters: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    await this.isolated(signal, async (directory, python, abort) => {
      await writeFactorBundle(this.records, source, directory);
      await writeFile(
        join(directory, 'input.json'),
        JSON.stringify({ source, parameters }),
        { mode: 0o600 },
      );
      await runPython(
        python,
        [
          join(
            this.context.runtime.paths.pluginRoot,
            'worker/factor_validate.py',
          ),
          join(this.context.runtime.paths.pluginRoot, 'sdk'),
          directory,
        ],
        directory,
        abort,
        30_000,
      );
    });
  }

  async analyze(
    actor: string,
    factorId: string,
    input: FactorAnalysisInput,
    signal: AbortSignal,
  ): Promise<FactorAnalysis> {
    const factor = await this.records.detail(factorId);
    if (!factor.enabled) throw new FactorError('请先启用因子');
    const version = input.version_id
      ? await this.records.version(input.version_id)
      : null;
    if (version && version.factor_id !== factorId)
      throw new FactorError('版本不属于当前因子');
    const { source, parameters } = version ?? factor;
    const market = input.market ?? factorMarket(input.symbols[0]);
    const duration = input.duration ?? 86400;
    const run: FactorAnalysis = {
      id: randomUUID(),
      factor_id: factorId,
      config: { ...input, market, duration },
      source,
      parameters,
      source_hash: sha256(source),
      status: 'running',
      message: '读取 K 线行情并执行因子分析',
      created_at: new Date().toISOString(),
      finished_at: null,
      report: null,
    };
    return this.isolated(signal, async (directory, python, abort) => {
      await this.records.saveAnalysis(actor, run, 0);
      try {
        const bars: Bar[] = [];
        if (input.symbols.some((s) => factorMarket(s) !== market))
          throw new FactorError('国内期货、币安现货和永续合约须分别分析');
        const missing = factorRequirements(
          factor.builtin?.fields ?? [],
          market,
          duration,
        );
        if (missing.length)
          throw new FactorError(
            '当前市场或周期缺少必要字段：' + missing.join('、'),
          );
        const now = Date.now() / 1000;
        const offset = marketDayOffset(input.symbols[0]);
        const start =
          Date.parse(input.start) / 1000 -
          offset -
          (market === 'futures' ? 3 * 86400 : 0);
        const end = Math.min(
          now,
          Date.parse(input.end) / 1000 - offset + 86400,
        );
        const inputs = await writeFactorBundle(this.records, source, directory);
        for (const symbol of input.symbols) {
          abort.throwIfAborted();
          const engine = marketEngine(this.market.config, symbol);
          const instrument = await this.market.state.instrument(engine, symbol);
          if (
            !instrument ||
            (market === 'futures'
              ? !['future', 'continuous'].includes(instrument.kind)
              : instrument.kind !== 'crypto') ||
            (instrument.kind === 'continuous' && !symbol.startsWith('KQ.m@'))
          )
            throw new FactorError(
              `请使用已收录的期货、主连或币安标的：${symbol}`,
            );
          // Built-ins declare their window. Allow the full SDK lookback for custom scripts.
          const warmup = await this.market.store.bars(
            engine,
            symbol,
            duration,
            {
              before: start,
              limit: Math.max(1, (factor.builtin?.lookback ?? 501) - 1),
              rebuildTicks: false,
            },
          );
          bars.push(...warmup);
          let after = start - 1;
          for (;;) {
            abort.throwIfAborted();
            const page = await this.market.store.bars(
              engine,
              symbol,
              duration,
              {
                after,
                before: Math.ceil(end),
                limit: 1000,
                rebuildTicks: false,
              },
            );
            if (!page.length) break;
            bars.push(...page);
            if (bars.length > 250_000)
              throw new FactorError('行情超过 25 万条，请缩短区间或减少合约');
            const next = page.at(-1)!.time;
            if (next <= after) throw new FactorError('行情分页未前进');
            after = next;
            if (page.length < 1000) break;
          }
        }
        abort.throwIfAborted();
        const snapshot = inputs.length ? bars.map((b) => ({ ...b })) : bars;
        if (inputs.length)
          await this.market.store.cryptoFactors.enrich(
            snapshot,
            inputs,
            abort,
            now,
          );
        await writeFile(
          join(directory, 'input.json'),
          JSON.stringify({
            source,
            parameters,
            config: run.config,
            bars: snapshot,
            now,
          }),
          { mode: 0o600 },
        );
        await runPython(
          python,
          [
            join(
              this.context.runtime.paths.pluginRoot,
              'worker/factor_analysis.py',
            ),
            join(this.context.runtime.paths.pluginRoot, 'sdk'),
            directory,
          ],
          directory,
          abort,
          180_000,
        );
        const file = await open(
          join(directory, 'result.json'),
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size > 8 * 1024 * 1024)
            throw new FactorError('分析产物无效或超过 8 MiB');
          run.report = JSON.parse(await file.readFile('utf8')) as FactorReport;
        } finally {
          await file.close();
        }
        abort.throwIfAborted();
        run.status = 'completed';
        run.message = '因子分析完成';
      } catch (error) {
        run.status = abort.aborted ? 'cancelled' : 'failed';
        run.message = abort.aborted
          ? '用户中止了操作或任务已超时'
          : (error instanceof Error ? error.message : '分析失败').slice(
              0,
              1000,
            );
      }
      run.finished_at = new Date().toISOString();
      await this.records.saveAnalysis(actor, run, 1);
      return run;
    });
  }
}
