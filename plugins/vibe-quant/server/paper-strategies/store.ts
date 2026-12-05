import { marketEngine, marketEngines } from '../market-engines.js';
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { z } from 'zod';
import {
  paperLedger,
  type PaperAccount,
  type PaperFill,
  type PaperStrategySummary,
} from '../../paper-trading.js';
import {
  fills,
  groups,
  fillColumns,
  type PaperMarket,
} from '../paper-trading/orders.js';
import { supports } from '../symbols.js';
import { StrategyError } from '../strategies/schema.js';
import { registrations, messages } from './migration.js';
import { inspectScript, type ScriptPosition } from './runtime.js';

const projection = `s.id, s.group_id AS "groupId", s.name, s.description, s.thread_id AS "threadId",
  s.spec->>'signalSymbol' AS "signalSymbol", s.spec->'symbols' AS symbols,
  s.starts_at AS "startsAt", s.ends_at AS "endsAt", s.last_event_at AS "lastEventAt",
  COALESCE(s.fault, (SELECT error FROM ${messages} WHERE strategy_id=s.id AND error IS NOT NULL ORDER BY created_at LIMIT 1), s.notice) AS note,
  CASE WHEN s.stopped_at IS NOT NULL AND s.ends_at <= s.stopped_at THEN 'expired'
       WHEN s.stopped_at IS NOT NULL THEN 'stopped' WHEN s.ends_at <= now() THEN 'expired'
       WHEN s.fault IS NOT NULL THEN 'error' WHEN s.starts_at > now() THEN 'scheduled'
       WHEN s.worker IS NULL OR s.lease_until<now() THEN 'waiting' ELSE 'active' END AS status`;
const createSchema = z.object({
  group_id: z.uuid(),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(2000),
  source: z.string().min(1).max(60000),
  starts_at: z.iso.datetime({ offset: true }).optional(),
  ends_at: z.iso.datetime({ offset: true }).optional(),
});
export type ScriptInput = z.infer<typeof createSchema>;

export async function strategyPositions(
  db: Pick<EntityManager, 'query'>,
  group: string,
  name: string,
) {
  const rows = await db.query<{ fill: PaperFill }[]>(
    `SELECT ${fillColumns} FROM ${fills}
    WHERE group_id=$1 AND details ? 'strategyName' AND details->>'strategyName'=$2 ORDER BY sequence`,
    [group, name],
  );
  return paperLedger(rows.map((r) => r.fill)).positions.map(
    ({ entry, cost, remaining }): ScriptPosition => ({
      entryId: entry.id,
      symbol: entry.symbol,
      direction: entry.signalDirection!,
      entryTime: entry.time,
      entryPrice: cost.entryPrice,
      ...(entry.leverage && { leverage: entry.leverage }),
      quantity: remaining,
    }),
  );
}

export class PaperStrategyStore {
  constructor(
    readonly db: DataSource,
    private market: () => PaperMarket,
  ) {}

  groups(owner: string) {
    return this.db.query<PaperAccount[]>(
      `SELECT id,name,settings FROM ${groups} WHERE user_id=$1 ORDER BY created_at,id`,
      [owner],
    );
  }

  list(owner: string, group?: string, history = false) {
    return this.db.query<PaperStrategySummary[]>(
      `SELECT ${projection}
      FROM ${registrations} s JOIN ${groups} g ON g.id=s.group_id
      WHERE g.user_id=$1 AND ($2::uuid IS NULL OR g.id=$2)
      ${history ? '' : 'AND s.stopped_at IS NULL AND (s.ends_at IS NULL OR s.ends_at > now())'} ORDER BY s.created_at DESC`,
      [owner, group ? z.uuid().parse(group) : null],
    );
  }

  async detail(owner: string, id: string) {
    const [row] = await this.db.query<
      (PaperStrategySummary & {
        source: string;
        state: unknown;
        lastOrders: unknown;
        engine: PaperFill['engine'];
      })[]
    >(
      `SELECT ${projection}, s.source, s.engine, s.checkpoint->'state' AS state, s.checkpoint->'lastOrders' AS "lastOrders"
      FROM ${registrations} s JOIN ${groups} g ON g.id=s.group_id WHERE g.user_id=$1 AND s.id=$2`,
      [owner, z.uuid().parse(id)],
    );
    if (!row) throw new StrategyError('PAPER_STRATEGY_NOT_FOUND', 404);
    const positions = await strategyPositions(this.db, row.groupId, row.name);
    const symbols = [
      ...new Set([
        row.signalSymbol,
        ...row.symbols,
        ...positions.map((p) => p.symbol),
      ]),
    ];
    const market = this.market();
    const demo = row.engine === 'binance' ? market.demo : undefined;
    const quotes = demo
      ? await demo.quotes(symbols)
      : await market.store.quotes(row.engine, symbols);
    const lastOrders =
      demo && Array.isArray(row.lastOrders)
        ? await demo.strategyResults(row.groupId, row.lastOrders)
        : row.lastOrders;
    return { ...row, positions, quotes, lastOrders };
  }

  async create(
    owner: string,
    threadId: string,
    raw: ScriptInput,
    signal?: AbortSignal,
  ) {
    const input = createSchema.parse(raw);
    const starts = new Date(input.starts_at ?? Date.now());
    const ends = input.ends_at ? new Date(input.ends_at) : null;
    if (ends && ends.getTime() <= Math.max(Date.now(), starts.getTime()))
      throw new StrategyError('PAPER_INVALID_TIME_WINDOW');
    const spec = await inspectScript(input.source);
    spec.symbols = [...new Set([spec.signalSymbol, ...spec.symbols])];
    const { config, state, demo } = this.market();
    const engine = marketEngine(config, spec.signalSymbol);
    if (!marketEngines(config).includes(engine))
      throw new StrategyError('PAPER_ENGINE_CHANGED');
    for (const symbol of spec.symbols) {
      signal?.throwIfAborted();
      const item =
        engine === 'binance' && demo
          ? await demo.instrument(symbol)
          : await state.instrument(engine, symbol);
      if (
        !item ||
        (engine === 'binance') !== symbol.startsWith('BINANCE.') ||
        !supports(engine, item) ||
        (engine === 'binance' && !item.cryptoRules)
      )
        throw new StrategyError('UNSUPPORTED_INSTRUMENT · ' + symbol);
    }
    return this.db.transaction(async (tx) => {
      const [group] = await tx.query(
        `SELECT id,settings FROM ${groups} WHERE id=$1 AND user_id=$2 FOR UPDATE`,
        [input.group_id, owner],
      );
      if (!group) throw new StrategyError('PAPER_GROUP_MISSING', 404);
      if ((group.settings.accountType === 'crypto') !== (engine === 'binance'))
        throw new StrategyError('PAPER_ACCOUNT_TYPE_MISMATCH');
      if (engine === 'binance' && group.settings.execution !== 'binance-demo')
        throw new StrategyError('DEMO_ACCOUNT_REQUIRED');
      signal?.throwIfAborted();
      await tx.query(
        `UPDATE ${registrations} SET stopped_at=ends_at WHERE group_id=$1 AND name=$2 AND stopped_at IS NULL AND ends_at<=now()`,
        [group.id, input.name],
      );
      const [row] = await tx.query(
        `INSERT INTO ${registrations} (id,group_id,name,description,source,spec,engine,thread_id,starts_at,ends_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
        [
          randomUUID(),
          group.id,
          input.name,
          input.description,
          input.source,
          spec,
          engine,
          threadId,
          starts,
          ends,
        ],
      );
      if (!row) throw new StrategyError('PAPER_STRATEGY_STOP_FIRST', 409);
      signal?.throwIfAborted();
      return {
        id: row.id,
        groupId: group.id,
        threadId,
        ...spec,
        startsAt: starts,
        endsAt: ends,
      };
    });
  }

  async stop(owner: string, id: string, signal?: AbortSignal) {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.query(
        `WITH stopped AS (UPDATE ${registrations} s SET stopped_at=COALESCE(stopped_at, now()), worker=NULL
        FROM ${groups} g WHERE s.id=$1 AND g.id=s.group_id AND g.user_id=$2 RETURNING s.id, s.stopped_at AS "stoppedAt") SELECT * FROM stopped`,
        [z.uuid().parse(id), owner],
      );
      if (!row) throw new StrategyError('PAPER_STRATEGY_NOT_FOUND', 404);
      await tx.query(
        `DELETE FROM ${messages} WHERE strategy_id=$1 AND fill_sequence IS NULL`,
        [id],
      );
      signal?.throwIfAborted();
      return row;
    });
  }
}
