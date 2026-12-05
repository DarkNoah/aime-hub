import type { FeedBatch } from '../sdk/feed.js';
import { ReadCache } from '../read-cache.js';
import type { Instrument, Bar } from '../../shared.js';
import {
  demoMinimumOpenCode,
  isPerpetual,
  type PaperMark,
  type PerpetualOpening,
} from '../../paper-trading.js';
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import type { PluginContext } from '@app/plugin-sdk/server';
import type {
  DemoCredentials,
  DemoPending,
  PaperFill,
} from '../../paper-trading.js';
import {
  BinanceDemo,
  clientOrderId,
  DemoApiError,
  DemoReject,
  type DemoIntent,
} from './binance-demo.js';
import { demoAccounts, demoOrders } from './migration.js';
import { fillColumns, fills, groups, TradeError } from './orders.js';
import { registrations, messages } from '../paper-strategies/migration.js';

interface Task {
  group_id: string;
  id: string;
  intent: DemoIntent;
  state: 'queued' | 'sent';
  claim: string;
  owner: string;
  credentials: string;
  created_at: Date;
  misses: number;
}
const pending = "state IN ('queued','sent')";
export class DemoBroker {
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  constructor(
    private db: DataSource,
    private secrets: PluginContext['secrets'],
    private api: () => BinanceDemo,
    private access: (owner: string) => Promise<void>,
    private subscriptionLimit: () => number = () => 100,
  ) {}
  private catalogs = new ReadCache<Instrument[]>(300000, 2);
  private openings = new ReadCache<PerpetualOpening>(2000, 512);
  private tickers = new ReadCache<Awaited<ReturnType<BinanceDemo['ticker']>>>(
    2000,
    512,
  );
  private candles = new ReadCache<Bar[]>(60_000, 1024);
  private subscriptions = new Map<
    string,
    { symbols: string[]; expires: number }
  >();
  async retain(owner: string, session: string, symbols: string[]) {
    const id = owner + ':' + session;
    const active = new Set(symbols);
    for (const [key, entry] of this.subscriptions) {
      if (entry.expires <= Date.now()) this.subscriptions.delete(key);
      else if (key !== id)
        for (const symbol of entry.symbols) active.add(symbol);
    }
    if (active.size > this.subscriptionLimit()) return false;
    this.subscriptions.set(id, { symbols, expires: Date.now() + 120000 });
    return true;
  }
  async release(owner: string, session: string) {
    this.subscriptions.delete(owner + ':' + session);
  }
  async instruments(query: string, cursor?: string) {
    const code = query.trim().toUpperCase();
    const venues = code.endsWith('-PERP') ? [true] : [false, true];
    const loaded = await Promise.allSettled(
      venues.map((f) =>
        this.catalogs.read(String(f), () => this.api().catalog(f)),
      ),
    );
    if (loaded.every((r) => r.status === 'rejected'))
      throw new TradeError('DEMO_MARKET_UNAVAILABLE');
    const items = loaded
      .flatMap((r) => (r.status === 'fulfilled' ? r.value : []))
      .filter(
        (i) =>
          (i.symbol.includes(code) || i.name.toUpperCase().includes(code)) &&
          (!cursor || i.symbol > cursor.slice(2)),
      )
      .sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
    return {
      items: items.slice(0, 60),
      nextCursor: items.length > 60 ? '2:' + items[59].symbol : null,
    };
  }
  async instrument(symbol: string) {
    return (
      await this.catalogs.read(String(isPerpetual(symbol)), () =>
        this.api().catalog(isPerpetual(symbol)),
      )
    ).find((i) => i.symbol === symbol);
  }
  private ticker(symbol: string) {
    return this.tickers.read(symbol, () => this.api().ticker(symbol));
  }
  private async opening(symbol: string) {
    const rules = (await this.instrument(symbol))?.cryptoRules;
    if (!rules) throw new DemoReject('PAPER_UNTRADEABLE');
    return this.api().perpetualOpening(symbol, rules);
  }
  async quotes(symbols: string[]) {
    const results = await Promise.allSettled(
      symbols.map((s) => this.ticker(s)),
    );
    return results.flatMap((r) =>
      r.status === 'fulfilled' ? [r.value.quote] : [],
    );
  }
  async marks(symbols: string[], openingSymbol?: string): Promise<PaperMark[]> {
    const results = await Promise.allSettled(
      symbols.map((symbol) =>
        Promise.all([
          this.ticker(symbol),
          symbol === openingSymbol && isPerpetual(symbol)
            ? this.openings
                .read(symbol, () => this.opening(symbol))
                .catch(() => undefined)
            : undefined,
        ]),
      ),
    );
    return results.flatMap((r) => {
      if (r.status !== 'fulfilled') return [];
      const [{ quote, book }, perpetualOpening] = r.value;
      const executionTime = book.sourceTime ?? quote.time;
      return [
        {
          symbol: quote.symbol,
          perpetualOpening,
          price: quote.last!,
          time: quote.time,
          executionTime,
          validUntil: executionTime + 15,
          buy: quote.ask,
          sell: quote.bid,
        },
      ];
    });
  }
  async batch(symbols: string[]): Promise<FeedBatch> {
    const now = Date.now() / 1000;
    const batch: FeedBatch = {
      quotes: [],
      bars: [],
      orderBooks: [],
      receivedAt: now,
      cursor: 'cache:' + now,
    };
    for (const symbol of symbols) {
      const durations: (60 | 3600)[] = now % 3600 < 90 ? [60, 3600] : [60];
      const [ticker, ...candles] = await Promise.all([
        this.ticker(symbol),
        ...durations.map((d) =>
          this.candles.read(symbol + ':' + d + ':' + Math.floor(now / d), () =>
            this.api().closedBars(symbol, d),
          ),
        ),
      ] as const);
      batch.quotes.push(ticker.quote);
      batch.orderBooks!.push(ticker.book);
      batch.bars.push(...candles.flat());
    }
    return batch;
  }
  start() {
    this.timer = setInterval(() => {
      this.active ??= this.process()
        .then(() => {})
        .catch(() => {})
        .finally(() => {
          this.active = undefined;
        });
    }, 1500);
    this.timer.unref();
  }
  async stop() {
    clearInterval(this.timer);
    await this.active;
  }
  async bind(
    tx: EntityManager,
    owner: string,
    group: string,
    credentials: DemoCredentials,
  ) {
    if (!this.secrets) throw new TradeError('DEMO_KEY_STORAGE_UNAVAILABLE');
    const info = await this.api()
      .spot(credentials)
      .catch((error) => {
        if (error instanceof DemoApiError) {
          if (error.status === 451)
            throw new TradeError('DEMO_REGION_UNAVAILABLE');
          if (error.code === -1021) throw new TradeError('DEMO_CLOCK_UNSYNCED');
          if ([-2014, -2015, -1022].includes(error.code))
            throw new TradeError('DEMO_KEY_VALIDATION_FAILED');
        }
        throw new TradeError('DEMO_CONNECTION_UNAVAILABLE');
      });
    if (!info.uid || !info.canTrade)
      throw new TradeError('DEMO_KEY_VALIDATION_FAILED');
    const encrypted = this.secrets.seal(
      JSON.stringify(credentials),
      owner + ':' + group,
    );
    const rows = await tx
      .query(
        `INSERT INTO ${demoAccounts}(group_id,exchange_uid,credentials) VALUES($1,$2,$3)
      ON CONFLICT(exchange_uid) DO UPDATE SET credentials=EXCLUDED.credentials WHERE ${demoAccounts}.group_id=EXCLUDED.group_id RETURNING group_id`,
        [group, info.uid, encrypted],
      )
      .catch((err) => {
        if (err.code === '23505') throw new TradeError('DEMO_ACCOUNT_MISMATCH');
        throw err;
      });
    if (!rows.length) throw new TradeError('DEMO_ACCOUNT_ALREADY_BOUND');
  }
  private open(
    owner: string,
    group: string,
    encrypted: string,
  ): DemoCredentials {
    if (!this.secrets) throw new TradeError('DEMO_KEY_STORAGE_UNAVAILABLE');
    return JSON.parse(this.secrets.open(encrypted, owner + ':' + group));
  }
  async snapshot(owner: string, group: string) {
    const [row] = await this.db.query(
      `SELECT a.credentials FROM ${demoAccounts} a JOIN ${groups} g ON g.id=a.group_id WHERE g.id=$1 AND g.user_id=$2`,
      [group, owner],
    );
    if (!row) throw new TradeError('DEMO_ACCOUNT_REQUIRED', 404);
    const orders = await this.db.query(
      `SELECT id,state,reason,intent->>'symbol' AS symbol,created_at FROM ${demoOrders} WHERE group_id=$1 AND NOT hidden AND state<>'filled' ORDER BY created_at DESC LIMIT 10`,
      [group],
    );
    const wallet = await this.api()
      .wallet(this.open(owner, group, row.credentials))
      .catch(() => null);
    return { wallet, orders };
  }
  async strategyResults(group: string, results: unknown[]) {
    const pending = results.filter(
      (r): r is { status: 'pending'; order_id: string; action: unknown } =>
        !!r &&
        typeof r === 'object' &&
        'status' in r &&
        r.status === 'pending' &&
        'order_id' in r &&
        typeof r.order_id === 'string',
    );
    if (!pending.length) return results;
    const rows = await this.db.query<
      { id: string; state: string; reason: string; fill: PaperFill | null }[]
    >(
      `SELECT d.id,d.state,d.reason,
      CASE WHEN f.id IS NOT NULL THEN f.details || jsonb_build_object('id',f.id,'entryId',f.entry_id,'quantity',f.quantity) END AS fill
      FROM ${demoOrders} d LEFT JOIN ${fills} f ON f.group_id=d.group_id AND f.id=d.id WHERE d.group_id=$1 AND d.id=ANY($2::uuid[])`,
      [group, pending.map((r) => r.order_id)],
    );
    const settled = new Map<unknown, unknown>();
    for (const r of pending) {
      const row = rows.find((o) => o.id === r.order_id);
      if (row?.fill) settled.set(r, { action: r.action, fill: row.fill });
      else if (row?.state === 'rejected')
        settled.set(r, { action: r.action, error: row.reason });
    }
    return results.map((r) => settled.get(r) ?? r);
  }
  async existing(
    tx: EntityManager,
    group: string,
    id: string,
    request: unknown,
  ): Promise<DemoPending | PaperFill | undefined> {
    const [row] = await tx.query(
      `SELECT state,reason,request=$3::jsonb AS matches FROM ${demoOrders} WHERE group_id=$1 AND id=$2`,
      [group, id, request],
    );
    if (!row) return;
    if (!row.matches) throw new TradeError('PAPER_ORDER_CONFLICT');
    if (row.state === 'rejected') throw new TradeError(row.reason);
    if (row.state === 'filled') {
      const [old] = await tx.query(
        `SELECT ${fillColumns} FROM ${fills} WHERE group_id=$1 AND id=$2`,
        [group, id],
      );
      if (!old) throw new TradeError('DEMO_RECORD_CLEARED');
      return old.fill;
    }
    return { pending: true, id, groupId: group };
  }
  async enqueue(
    tx: EntityManager,
    group: string,
    id: string,
    request: unknown,
    intent: DemoIntent,
    remaining?: number,
  ): Promise<DemoPending> {
    // The caller owns the account row lock. Reserve unconfirmed exits against
    // this specific opening lot so concurrent partial closes cannot oversell it.
    if (intent.entryId && remaining !== undefined) {
      const [reserved] = await tx.query(
        `SELECT COALESCE(SUM((intent->>'quantity')::numeric),0) AS quantity FROM ${demoOrders} WHERE group_id=$1 AND intent->>'entryId'=$2 AND ${pending}`,
        [group, intent.entryId],
      );
      if (
        Number((Number(reserved.quantity) + intent.quantity).toPrecision(15)) >
        remaining
      )
        throw new TradeError('PAPER_POSITION_CHANGED');
    }
    const [row] = await tx.query(
      `INSERT INTO ${demoOrders}(group_id,id,request,intent) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
      [group, id, request, intent],
    );
    if (!row) throw new TradeError('DEMO_ORDER_IN_PROGRESS');
    return { pending: true, id, groupId: group };
  }
  async finish(result: DemoPending | PaperFill) {
    if (!('pending' in result)) return result;
    await this.process(result);
    return this.db.transaction(async (tx) => {
      const [row] = await tx.query(
        `SELECT request FROM ${demoOrders} WHERE group_id=$1 AND id=$2`,
        [result.groupId, result.id],
      );
      return row
        ? (await this.existing(tx, result.groupId, result.id, row.request))!
        : result;
    });
  }
  async process(order?: DemoPending) {
    // Commit the claim before any network action. Once 'sent' is durable,
    // retries only QUERY this client ID, even after a process or DB failure.
    const [task] = await this.db.query<Task[]>(
      `WITH next AS (
      SELECT d.group_id,d.id FROM ${demoOrders} d WHERE ${pending} AND due<=now()
      AND NOT EXISTS (SELECT 1 FROM ${demoOrders} earlier WHERE earlier.group_id=d.group_id AND earlier.sequence<d.sequence AND earlier.${pending})
      AND ($1::uuid IS NULL OR (d.group_id=$1 AND d.id=$2)) ORDER BY due,d.sequence LIMIT 1 FOR UPDATE OF d SKIP LOCKED), claimed AS (
      UPDATE ${demoOrders} d SET claim=$3,due=now()+interval '90 seconds' FROM next n,${groups} g,${demoAccounts} a
      WHERE d.group_id=n.group_id AND d.id=n.id AND g.id=d.group_id AND a.group_id=g.id
      RETURNING d.*,g.user_id AS owner,a.credentials) SELECT * FROM claimed`,
      [order?.groupId ?? null, order?.id ?? null, randomUUID()],
    );
    if (!task) return;
    const args = [task.group_id, task.id, task.claim];
    let sent = task.state === 'sent';
    let placing = false;
    try {
      const api = this.api(),
        key = this.open(task.owner, task.group_id, task.credentials);
      const id = clientOrderId(task.group_id, task.id);
      let response;
      if (!sent) {
        if (Date.now() - task.created_at.getTime() > 90_000)
          throw new DemoReject('PAPER_SIGNAL_EXPIRED');
        await this.access(task.owner);
        if (isPerpetual(task.intent.symbol) && !task.intent.entryId) {
          const { minQuantity } = await this.opening(task.intent.symbol);
          if (task.intent.quantity < minQuantity)
            throw new DemoReject(demoMinimumOpenCode + minQuantity);
        }
        const params = await api.prepare(key, task.intent, id);
        const [claimed] = await this.db.query(
          `WITH claimed AS (UPDATE ${demoOrders} SET state='sent' WHERE group_id=$1 AND id=$2 AND claim=$3 AND state='queued' RETURNING id) SELECT id FROM claimed`,
          args,
        );
        if (!claimed) return;
        sent = true;
        placing = true;
        response = await api.place(key, task.intent, params);
        placing = false;
      } else response = await api.query(key, task.intent, id);
      const fill = await api.receipt(
        key,
        task.intent,
        id,
        response,
        task.created_at,
      );
      if (fill) {
        await this.db.transaction(async (tx) => {
          await tx.query(`SELECT id FROM ${groups} WHERE id=$1 FOR UPDATE`, [
            task.group_id,
          ]);
          const [locked] = await tx.query(
            `SELECT id FROM ${demoOrders} WHERE group_id=$1 AND id=$2 AND claim=$3 FOR UPDATE`,
            args,
          );
          if (!locked) return;
          const intent = task.intent;
          const details = {
            ...intent,
            ...fill,
            engine: 'binance',
            kind: 'crypto',
            multiplier: 1,
            entryPrice: intent.entryPrice ?? fill.price,
            quoteTime: fill.time,
          };
          const [stored] = await tx.query(
            `INSERT INTO ${fills}(group_id,id,entry_id,quantity,details) VALUES($1,$2,$3,$4,$5) RETURNING sequence`,
            [task.group_id, task.id, intent.entryId, fill.quantity, details],
          );
          await tx.query(
            `UPDATE ${demoOrders} SET state='filled',claim=NULL,reason=NULL WHERE group_id=$1 AND id=$2`,
            args.slice(0, 2),
          );
          if (intent.strategyId)
            await tx.query(
              `INSERT INTO ${messages}(id,strategy_id,prompt,fill_sequence) SELECT $1,id,$3,$4 FROM ${registrations} WHERE id=$2`,
              [
                randomUUID(),
                intent.strategyId,
                `Binance Demo ${intent.symbol} ${intent.entryId ? '平仓' : '开仓'}成交 ${fill.quantity}，均价 ${fill.price}，交易所订单 ${fill.exchangeOrderId}。`,
                stored.sequence,
              ],
            );
        });
        return;
      }
    } catch (error) {
      // A request that never left this process is indistinguishable from a lost
      // response until the signed request has expired and the exchange repeatedly
      // confirms its absence. Never infer absence after the order retention window.
      const age = Date.now() - task.created_at.getTime();
      const absent =
        task.state === 'sent' &&
        error instanceof DemoApiError &&
        error.code === -2013 &&
        age > 180000 &&
        age < 86400000;
      if (absent && task.misses < 2) {
        await this.db.query(
          `UPDATE ${demoOrders} SET misses=misses+1,due=now()+interval '30 seconds',reason='DEMO_AWAITING_CONFIRMATION',claim=NULL WHERE group_id=$1 AND id=$2 AND claim=$3`,
          args,
        );
        return;
      }
      const definite =
        absent ||
        error instanceof DemoReject ||
        (!sent && error instanceof DemoApiError) ||
        (placing &&
          error instanceof DemoApiError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.code < 0 &&
          ![-1000, -1001, -1006, -1007].includes(error.code) &&
          !error.duplicate);
      if (definite) {
        const reason = absent
          ? 'DEMO_ORDER_NOT_FOUND'
          : error instanceof DemoReject
            ? error.message
            : 'DEMO_EXCHANGE_' + (error as DemoApiError).code;
        await this.db.query(
          `UPDATE ${demoOrders} SET state='rejected',reason=$4,claim=NULL WHERE group_id=$1 AND id=$2 AND claim=$3`,
          [...args, reason],
        );
        if (task.intent.strategyId)
          await this.db.query(
            `UPDATE ${registrations} SET notice=$2 WHERE id=$1`,
            [task.intent.strategyId, reason],
          );
        return;
      }
    }
    await this.db.query(
      `UPDATE ${demoOrders} SET due=now()+interval '5 seconds',misses=0,reason=$4,claim=NULL WHERE group_id=$1 AND id=$2 AND claim=$3`,
      [
        ...args,
        sent ? 'DEMO_AWAITING_CONFIRMATION' : 'DEMO_CONNECTION_UNAVAILABLE',
      ],
    );
  }
}
