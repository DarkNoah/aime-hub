import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import type { PluginContext } from '@app/plugin-sdk/server';
import type { Engine, SyncStatus } from '../../shared.js';
import { indexOptionSeries } from '../../option-families.js';
import {
  groups,
  recordPaperOrder,
  paperOrderQuote,
  TradeError,
  type PaperMarket,
} from '../paper-trading/orders.js';
import { cachedBatch } from '../sdk/cached-batch.js';
import type { StrategyFeed } from '../sdk/feed.js';
import type { StrategySubscriptions } from '../sdk/subscriptions.js';
import { StrategyError } from '../strategies/schema.js';
import { messages, registrations } from './migration.js';
import { marketFrame, type PaperCheckpoint } from './market.js';
import {
  runScript,
  type ScriptAction,
  type ScriptPosition,
  type ScriptSpec,
} from './runtime.js';
import { strategyPositions } from './store.js';

interface Registration {
  id: string;
  group_id: string;
  owner: string;
  name: string;
  source: string;
  spec: ScriptSpec;
  engine: Engine;
  thread_id: string;
  starts_at: Date;
  ends_at: Date | null;
  cursor: string | null;
  checkpoint: PaperCheckpoint;
}
export interface RunnerMarket extends PaperMarket {
  assertAccess?: (owner: string) => Promise<void>;
  feed: StrategyFeed;
  subscriptions: Pick<StrategySubscriptions, 'retain' | 'release'>;
  status: () => SyncStatus;
  select: (
    owner: string,
    source: string,
    direction: 'long' | 'short',
    quantity: number,
    time: number,
    signal: AbortSignal,
  ) => Promise<string | null>;
}
type Prepared = {
  action: ScriptAction;
  symbol?: string;
  error?: string;
  observation?: Awaited<ReturnType<typeof paperOrderQuote>>;
};
export class PaperStrategyWorker {
  private readonly id = randomUUID();
  private readonly abort = new AbortController();
  private readonly leases = new Map<
    string,
    { owner: string; symbols: string; at: number }
  >();
  private timer?: ReturnType<typeof setInterval>;
  private processing?: Promise<void>;
  private readonly running = new Map<string, Promise<void>>();
  private delivering?: Promise<void>;
  constructor(
    private db: DataSource,
    private market: RunnerMarket,
    private trigger: NonNullable<PluginContext['triggerThread']>,
  ) {}

  start() {
    const poll = () => {
      this.processing ??= this.cycle(false)
        .catch(() => console.error('模拟策略行情处理暂不可用'))
        .finally(() => {
          this.processing = undefined;
        });
      this.delivering ??= this.deliver()
        .catch(() => console.error('模拟策略消息投递暂不可用'))
        .finally(() => {
          this.delivering = undefined;
        });
    };
    this.timer = setInterval(poll, 1000);
    poll();
  }
  async shutdown() {
    clearInterval(this.timer);
    this.abort.abort();
    await Promise.allSettled([this.processing, this.delivering]);
    await Promise.allSettled(this.running.values());
    await Promise.allSettled(
      [...this.leases].map(([id, lease]) =>
        this.market.subscriptions.release(lease.owner, this.session(id)),
      ),
    );
    await this.db.query(
      `UPDATE ${registrations} SET worker=NULL,lease_until=NULL WHERE worker=$1`,
      [this.id],
    );
  }
  private session(id: string) {
    return 'script:' + this.id + ':' + id;
  }

  async cycle(drain = true) {
    const status = this.market.status().state;
    // Optional Binance analytics can fail while fresh market quotes still arrive.
    if (
      (status === 'starting' || status === 'error') &&
      this.market.config.engine !== 'binance'
    )
      return;
    await this.db.query(
      `WITH expired AS (UPDATE ${registrations} SET stopped_at=ends_at WHERE stopped_at IS NULL AND ends_at<=now() RETURNING id) DELETE FROM ${messages} WHERE fill_sequence IS NULL AND strategy_id IN (SELECT id FROM expired)`,
    );
    // The collector can be replicated. A short renewable lease selects one feed, and
    // the owner/cursor check in the commit transaction fences late decisions.
    const eligible = `s.stopped_at IS NULL AND s.fault IS NULL AND u.banned IS NOT TRUE
      AND s.engine=$2 AND s.starts_at<=now()+interval '2 minutes'`;
    const rows = await this.db.query<Registration[]>(
      `WITH claimed AS (
        UPDATE ${registrations} s SET worker=$1, lease_until=now()+interval '30 seconds'
        FROM ${groups} g JOIN users u ON u.id=g.user_id
        WHERE s.group_id=g.id AND ${eligible}
          AND (s.worker IS NULL OR s.lease_until<now() OR (s.worker=$1 AND s.lease_until<=now()+interval '15 seconds'))
        RETURNING s.*,g.user_id AS owner)
      SELECT * FROM claimed
      UNION ALL SELECT s.*,g.user_id AS owner FROM ${registrations} s
        JOIN ${groups} g ON s.group_id=g.id JOIN users u ON u.id=g.user_id
        WHERE ${eligible} AND s.worker=$1 AND s.lease_until>now()+interval '15 seconds'`,
      [this.id, this.market.config.engine],
    );
    const active = new Set(rows.map((r) => r.id));
    for (const [id, lease] of this.leases) {
      if (active.has(id)) continue;
      await this.market.subscriptions.release(lease.owner, this.session(id));
      this.leases.delete(id);
    }
    for (const row of rows) {
      if (!this.running.has(row.id)) {
        const job = this.process(row)
          .catch(async (e) => {
            if (this.abort.signal.aborted) return;
            const invalid =
              e instanceof StrategyError ||
              (e instanceof Error && e.name === 'ZodError');
            const note =
              e instanceof StrategyError
                ? e.code
                : invalid
                  ? '策略返回的数据或委托格式无效'
                  : '行情或存储暂不可用，等待重试';
            await this.db.query(
              `UPDATE ${registrations} SET notice=$3, fault=CASE WHEN $4 THEN $3 ELSE NULL END WHERE id=$1 AND worker=$2 AND stopped_at IS NULL`,
              [row.id, this.id, note, invalid],
            );
          })
          .catch(() => console.error('无法保存模拟策略运行状态'))
          .finally(() => this.running.delete(row.id));
        this.running.set(row.id, job);
      }
    }
    if (drain) await Promise.all(this.running.values());
  }

  private async process(row: Registration) {
    const { market } = this;
    const lease = this.leases.get(row.id);
    const demo = row.engine === 'binance' ? market.demo : undefined;
    const remote = !!demo || market.status().state === 'standby';
    if (
      !remote &&
      row.cursor === market.feed.cursor &&
      lease &&
      Date.now() - lease.at < 45_000
    )
      return;
    const positions = await strategyPositions(this.db, row.group_id, row.name);
    const spot = indexOptionSeries(row.spec.signalSymbol)?.underlying;
    const symbols = [
      ...new Set([
        ...row.spec.symbols,
        ...positions.map((p) => p.symbol),
        ...(spot ? [spot] : []),
      ]),
    ].sort();
    const mains = symbols.filter((s) => s.startsWith('KQ.m@'));
    if (mains.length) {
      const quotes = await market.store.quotes(row.engine, mains);
      for (const q of quotes)
        if (q.underlying && !symbols.includes(q.underlying))
          symbols.push(q.underlying);
    }
    const key = symbols.join(',');
    if (lease?.symbols !== key || Date.now() - lease.at > 45_000) {
      await market.assertAccess?.(row.owner);
      if (
        !(await market.subscriptions.retain(
          row.owner,
          this.session(row.id),
          symbols,
        ))
      )
        throw new StrategyError('SUBSCRIPTION_LIMIT');
      this.leases.set(row.id, {
        owner: row.owner,
        symbols: key,
        at: Date.now(),
      });
    }
    if (this.abort.signal.aborted) return;
    const check = row.checkpoint;
    const now = Date.now() / 1000;
    const cacheCursor = row.cursor?.startsWith('cache:');
    if (
      remote &&
      cacheCursor &&
      (now - Number(row.cursor!.slice(6)) < 2 || +row.starts_at > Date.now())
    )
      return;
    let page;
    if (remote && cacheCursor) {
      if (now - Number(row.cursor!.slice(6)) > 90) check.gap = true;
      const batch = demo
        ? await demo.batch(symbols)
        : await cachedBatch(
            market.store,
            row.engine,
            symbols,
            now,
            Math.max(check.since ?? 0, +row.starts_at / 1000),
          );
      page = { cursor: batch.cursor, batches: [batch] };
    } else if (!remote && row.cursor) {
      page = market.feed.read(row.cursor, new Set(symbols));
    }
    if (!page) {
      check.gap = !!row.cursor;
      check.since = Date.now() / 1000;
      await this.commit(
        row,
        remote ? 'cache:' + now : market.feed.cursor,
        [],
        positions,
        check,
        null,
        row.cursor ? '行情游标中断，已从新行情恢复' : null,
      );
      return;
    }
    if (page.cursor === row.cursor) return;
    if (
      page.batches.some(
        (batch) =>
          batch.receivedAt < now - 90 &&
          batch.receivedAt >= +row.starts_at / 1000,
      )
    )
      check.gap = true;
    const frame = marketFrame(
      page.batches,
      row.engine,
      Math.max(check.since ?? 0, +row.starts_at / 1000),
      (check.seen ??= {}),
      Date.now() / 1000,
    );
    if (!frame) {
      await this.commit(row, page.cursor, [], positions, check, null);
      return;
    }
    if (row.engine === 'binance' && market.demo && check.lastOrders)
      check.lastOrders = await market.demo.strategyResults(
        row.group_id,
        check.lastOrders,
      );
    const { state, actions } = await runScript(row.source, {
      market: frame,
      state: check.state ?? {},
      positions,
      lastOrders: check.lastOrders ?? [],
      gap: !!check.gap,
    });
    check.state = state;
    check.gap = false;
    if (actions.length) await market.assertAccess?.(row.owner);
    const prepared: Prepared[] = [];
    for (const action of actions) {
      if (action.type === 'trigger') {
        prepared.push({ action });
        continue;
      }
      const symbol =
        action.type === 'enter'
          ? row.engine === 'binance'
            ? row.spec.signalSymbol
            : await market.select(
                row.owner,
                row.spec.signalSymbol,
                action.direction,
                action.quantity,
                frame.receivedAt,
                this.abort.signal,
              )
          : positions.find((p) => p.entryId === action.entryId)?.symbol;
      if (!symbol) {
        prepared.push({
          action,
          error:
            action.type === 'enter'
              ? 'PAPER_NO_ELIGIBLE_OPTION'
              : 'PAPER_POSITION_CHANGED',
        });
        continue;
      }
      prepared.push({
        action,
        symbol,
        observation:
          row.engine === 'binance'
            ? undefined
            : await paperOrderQuote(market, row.engine, symbol),
      });
    }
    await this.commit(
      row,
      page.cursor,
      prepared,
      positions,
      check,
      frame.receivedAt,
    );
  }

  private async commit(
    row: Registration,
    cursor: string,
    actions: Prepared[],
    positions: ScriptPosition[],
    check: PaperCheckpoint,
    eventTime: number | null,
    notice?: string | null,
  ) {
    await this.db.transaction(async (tx) => {
      // Account deletion cascades to registrations. Take locks in that same
      // order when a strategy may write a fill for this account.
      if (actions.some(({ action }) => action.type !== 'trigger')) {
        await tx.query(`SELECT id FROM ${groups} WHERE id=$1 FOR UPDATE`, [
          row.group_id,
        ]);
      }
      const [current] = await tx.query(
        `SELECT id FROM ${registrations}
        WHERE id=$1 AND worker=$2 AND cursor IS NOT DISTINCT FROM $3 AND stopped_at IS NULL AND fault IS NULL
        AND (ends_at IS NULL OR ends_at>clock_timestamp()) FOR NO KEY UPDATE`,
        [row.id, this.id, row.cursor],
      );
      if (!current || this.abort.signal.aborted) return;
      const results: unknown[] = [];
      for (const { action, symbol, error, observation } of actions) {
        if (action.type === 'trigger') {
          await tx.query(
            `INSERT INTO ${messages}(id,strategy_id,prompt) VALUES($1,$2,$3)`,
            [randomUUID(), row.id, action.prompt],
          );
          continue;
        }
        try {
          if (error) throw new TradeError(error);
          if (eventTime && Date.now() / 1000 - eventTime > 90)
            throw new TradeError('PAPER_SIGNAL_EXPIRED');
          const held =
            action.type === 'exit'
              ? positions.find((p) => p.entryId === action.entryId)
              : undefined;
          if (action.type === 'exit' && !held)
            throw new TradeError('PAPER_POSITION_CHANGED');
          const fill = await recordPaperOrder(
            tx,
            this.market,
            row.owner,
            row.group_id,
            row.engine === 'binance' &&
              action.type === 'exit' &&
              action.quantity === undefined &&
              held
              ? { id: randomUUID(), entryId: held.entryId }
              : {
                  id: randomUUID(),
                  engine: row.engine,
                  symbol: held?.symbol ?? symbol!,
                  side:
                    row.engine === 'binance'
                      ? action.type === 'enter'
                        ? action.direction
                        : held!.direction
                      : 'long',
                  leverage:
                    action.type === 'enter' ? action.leverage : undefined,
                  quantity: action.quantity ?? held!.quantity,
                  entryId: held?.entryId,
                },
            {
              id: row.id,
              name: row.name,
              direction:
                action.type === 'enter' ? action.direction : held!.direction,
            },
            observation,
          );
          results.push(
            'pending' in fill
              ? { action, order_id: fill.id, status: 'pending' }
              : { action, fill },
          );
        } catch (e) {
          if (!(e instanceof TradeError)) throw e;
          results.push({ action, error: e.message });
          notice = e.message;
        }
      }
      if (results.length) check.lastOrders = results;
      this.abort.signal.throwIfAborted();
      await tx.query(
        `UPDATE ${registrations} SET checkpoint=$2,cursor=$3,
        last_event_at=COALESCE(to_timestamp($4),last_event_at), notice=CASE WHEN $5 THEN $6 ELSE notice END WHERE id=$1`,
        [
          row.id,
          check,
          cursor,
          eventTime,
          notice !== undefined || results.length > 0,
          notice ?? null,
        ],
      );
    });
  }

  async deliver() {
    // Holding the registration lock serializes stop and submission. ThreadService
    // deduplicates this durable input ID if the host accepted it before a crash.
    await this.db.transaction(async (tx: EntityManager) => {
      const [item] =
        await tx.query(`SELECT m.id,m.prompt,s.id AS strategy,s.name,s.thread_id,g.user_id
        FROM ${messages} m JOIN ${registrations} s ON s.id=m.strategy_id JOIN ${groups} g ON g.id=s.group_id
        WHERE m.due<=now() AND (m.fill_sequence IS NOT NULL OR (s.stopped_at IS NULL AND (s.ends_at IS NULL OR s.ends_at>now())))
        AND NOT EXISTS (SELECT 1 FROM ${messages} earlier WHERE earlier.strategy_id=m.strategy_id AND earlier.fill_sequence<m.fill_sequence)
        ORDER BY m.created_at,m.id LIMIT 1 FOR NO KEY UPDATE OF s,m SKIP LOCKED`);
      if (!item || this.abort.signal.aborted) return;
      try {
        await this.trigger(
          item.user_id,
          item.thread_id,
          item.id,
          `[模拟交易策略 · ${item.name} · ${item.strategy}]\n${item.prompt}`,
        );
      } catch {
        await tx.query(
          `UPDATE ${messages} SET attempts=attempts+1, error='原会话暂未接受消息，等待重试',
          due=now()+least(300,5*(attempts+1))*interval '1 second' WHERE id=$1`,
          [item.id],
        );
        return;
      }
      await tx.query(`DELETE FROM ${messages} WHERE id=$1`, [item.id]);
    });
  }
}
