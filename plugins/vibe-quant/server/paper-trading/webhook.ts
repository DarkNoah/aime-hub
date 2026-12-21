import { randomUUID, timingSafeEqual } from 'node:crypto';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import type { EntityManager } from 'typeorm';
import type { PluginContext } from '@app/plugin-sdk/server';
import type { DemoPending, PaperFill, PaperSide } from '../../paper-trading.js';
import {
  paperFutureProduct,
  paperLedger,
  paperMaxLeverage,
  paperPosition,
  paperReasonLimit,
  validPaperSize,
} from '../../paper-trading.js';
import { marketEngine } from '../market-engines.js';
import { continuousFamily, NEAR_PREFIX } from '../../shared.js';
import { symbolSchema } from '../symbols.js';
import { demoOrders, webhookEvents } from './migration.js';
import {
  accountFills,
  executePaperOrder,
  fillColumns,
  fills,
  groups,
  lockPaperAccount,
  paperOrderQuote,
  TradeError,
  type PaperMarket,
} from './orders.js';
import { mainFutureSymbol } from './main-future.js';
import {
  readOptionMarket,
  waitForWebhookOption,
  WebhookOptionError,
} from './webhook-option.js';
import { paperOrderMessages } from '../../paper-order-messages.js';

const eventId = z.string().trim().min(1).max(128);
const reason = z
  .string()
  .trim()
  .max(paperReasonLimit)
  .refine((text) => !text.includes('\0'))
  .transform((text) => text || undefined)
  .optional();
const target = {
  symbol: symbolSchema,
  side: z.enum(['long', 'short']),
  contract: z.enum(['future', 'option']).optional(),
};
const close = {
  eventId,
  reason,
  action: z.literal('close'),
  quantity: z.number().positive().optional(),
};
const eventSchema = z.union([
  z.strictObject({
    eventId,
    reason,
    action: z.literal('open'),
    ...target,
    quantity: z.number().positive(),
    leverage: z.number().int().min(1).max(paperMaxLeverage).optional(),
  }),
  // The sender's eventId identifies the opening. Older split exits may name it separately.
  z.strictObject({ ...close, openEventId: eventId.optional() }),
  z.strictObject({ ...close, ...target }),
]);
type Event = z.infer<typeof eventSchema>;
type HookContext = Pick<
  PluginContext,
  'database' | 'secrets' | 'assertEnabled'
>;
export type SelectPaperOption = (
  owner: string,
  source: string,
  direction: PaperSide,
  quantity: number,
  time: number,
  signal: AbortSignal,
) => Promise<string | null>;

export async function paperWebhookSettings(
  context: Pick<HookContext, 'database' | 'secrets'>,
  owner: string,
  group: string,
  notifications?: boolean,
) {
  const box = context.secrets;
  if (!box) throw new TradeError('WEBHOOK_SECRET_UNAVAILABLE');
  const purpose = 'paper-webhook:' + group;
  const [row] = await context.database.query<
    { secret: string; notifications: boolean }[]
  >(
    `WITH changed AS (UPDATE ${groups} SET webhook_secret=COALESCE(webhook_secret,$3),
      webhook_notifications=COALESCE($4,webhook_notifications)
      WHERE id=$1 AND user_id=$2 RETURNING webhook_secret AS secret, webhook_notifications AS notifications)
      SELECT * FROM changed`,
    [group, owner, box.seal(nanoid(16), purpose), notifications ?? null],
  );
  if (!row) throw new TradeError('PAPER_GROUP_MISSING', 404);
  return {
    secret: box.open(row.secret, purpose),
    notifications: row.notifications,
  };
}

async function findOpening(tx: EntityManager, group: string, id: string) {
  const rows = await tx.query<
    { order_id: string; request: Extract<Event, { action: 'open' }> }[]
  >(
    `SELECT order_id,request FROM ${webhookEvents}
      WHERE group_id=$1 AND event_id=$2 AND action='open'`,
    [group, id],
  );
  return rows.at(0);
}

async function closingPosition(
  tx: EntityManager,
  group: string,
  event: Extract<Event, { action: 'close' }>,
  ledger: ReturnType<typeof paperLedger>,
) {
  // Find surviving lots by the sender's original signal, even after a rollover
  // or when several option entries have been combined in the displayed position.
  const lots = ledger.positions.flatMap((position) => position.lots);
  const opening = await findOpening(tx, group, event.eventId);
  let entryId = opening?.order_id;
  if (opening) {
    // Never redirect a known event ID to another lot, even after it has closed.
    const original = opening.request;
    if (
      ('openEventId' in event && event.openEventId !== event.eventId) ||
      ('symbol' in event &&
        (event.symbol !== original.symbol ||
          event.side !== original.side ||
          (event.contract ?? 'future') !== (original.contract ?? 'future')))
    )
      throw new TradeError('PAPER_ORDER_CONFLICT');
  } else if ('symbol' in event) {
    // Older senders use a separate close ID and identify a single live lot.
    const rows = await tx.query<{ order_id: string }[]>(
      `SELECT order_id FROM ${webhookEvents} WHERE group_id=$1 AND action='open'
        AND order_id=ANY($2::uuid[]) AND request->>'symbol'=$3 AND request->>'side'=$4
        AND COALESCE(request->>'contract','future')=$5`,
      [
        group,
        lots.map((lot) => lot.entry.id),
        event.symbol,
        event.side,
        event.contract ?? 'future',
      ],
    );
    if (rows.length > 1) throw new TradeError('WEBHOOK_OPEN_EVENT_REQUIRED');
    entryId = rows[0]?.order_id;
  } else if (event.openEventId) {
    entryId = (await findOpening(tx, group, event.openEventId))?.order_id;
  }
  const lot = lots.find((lot) => lot.entry.id === entryId);
  if (!lot) throw new TradeError('PAPER_POSITION_CHANGED');
  return paperPosition([lot]);
}

async function prepareOption(
  market: PaperMarket,
  select: SelectPaperOption,
  owner: string,
  event: Extract<Event, { action: 'open' }>,
  signal: AbortSignal,
) {
  if (
    !paperFutureProduct(event.symbol) ||
    event.leverage !== undefined ||
    !validPaperSize({ kind: 'option', symbol: event.symbol }, event.quantity)
  )
    throw new TradeError('PAPER_INVALID_ORDER');
  const time = Date.now() / 1000;
  const source = await mainFutureSymbol(market, event.symbol, time).catch(
    (error) => {
      if (
        !(error instanceof TradeError) ||
        error.message !== 'PAPER_UNTRADEABLE'
      )
        throw error;
      throw new WebhookOptionError(
        event.symbol.startsWith(NEAR_PREFIX)
          ? 'NEAR_CONTRACT_UNAVAILABLE'
          : 'MAIN_CONTRACT_UNAVAILABLE',
        `${event.symbol} 缺少有效的实际合约映射或最新报价。`,
        undefined,
        error.message,
      );
    },
  );
  signal.throwIfAborted();
  const symbol = await select(
    owner,
    source,
    event.side,
    event.quantity,
    time,
    signal,
  );
  signal.throwIfAborted();
  if (!symbol)
    throw new WebhookOptionError(
      'NO_VALID_CONTRACTS',
      `${source} 没有符合选约条件的期权。`,
    );
  const observation = await paperOrderQuote(
    market,
    marketEngine(market.config, symbol),
    symbol,
  );
  return { symbol, observation };
}

async function submit(
  tx: EntityManager,
  market: PaperMarket,
  select: SelectPaperOption,
  owner: string,
  group: string,
  event: Event,
  signal: AbortSignal,
) {
  const owned = await lockPaperAccount(tx, owner, group);
  const [previous] = await tx.query<
    { order_id: string; symbol: string; matches: boolean }[]
  >(
    `SELECT order_id,symbol,request=$3::jsonb AS matches FROM ${webhookEvents}
      WHERE group_id=$1 AND event_id=$2 AND action=$4`,
    [group, event.eventId, event, event.action],
  );
  if (previous) {
    if (!previous.matches) throw new TradeError('PAPER_ORDER_CONFLICT');
    const [row] = await tx.query<{ fill: PaperFill }[]>(
      `SELECT ${fillColumns} FROM ${fills} WHERE group_id=$1 AND id=$2`,
      [group, previous.order_id],
    );
    if (row) return { result: row.fill, symbol: previous.symbol };
    const [demo] = await tx.query(
      `SELECT id FROM ${demoOrders} WHERE group_id=$1 AND id=$2`,
      [group, previous.order_id],
    );
    if (!demo) throw new TradeError('WEBHOOK_RECORD_CLEARED');
    return {
      result: { pending: true as const, groupId: group, id: previous.order_id },
      symbol: previous.symbol,
    };
  }

  if ('contract' in event && event.contract && !continuousFamily(event.symbol))
    throw new TradeError('PAPER_INVALID_ORDER');
  if (
    event.action === 'open' &&
    event.symbol.startsWith('BINANCE.') !==
      (owned.settings.accountType === 'crypto')
  )
    throw new TradeError('PAPER_ACCOUNT_TYPE_MISMATCH');
  const option =
    event.action === 'open' && event.contract === 'option'
      ? await readOptionMarket(signal, () =>
          prepareOption(market, select, owner, event, signal),
        )
      : undefined;
  const ledger = paperLedger(await accountFills(tx, group));
  const id = randomUUID();
  const order = {
    tx,
    market,
    groupId: group,
    owned,
    ledger,
    reason: event.reason,
  };
  let symbol: string, result: PaperFill | DemoPending;
  if (event.action === 'close') {
    const position = await closingPosition(tx, group, event, ledger);
    symbol = position.entry.symbol;
    result = await executePaperOrder({
      ...order,
      position,
      input: { id, entryId: position.entry.id, quantity: event.quantity },
    });
  } else {
    symbol =
      option?.symbol ??
      (await mainFutureSymbol(market, event.symbol, Date.now() / 1000));
    if (option) signal.throwIfAborted();
    result = await executePaperOrder({
      ...order,
      observation: option?.observation,
      input: {
        id,
        symbol,
        side: option ? 'long' : event.side,
        quantity: event.quantity,
        leverage: event.leverage,
        engine: marketEngine(market.config, symbol),
      },
    }).catch((error) => {
      if (
        !option ||
        !(error instanceof TradeError) ||
        error.message !== 'PAPER_QUOTE_UNAVAILABLE'
      )
        throw error;
      throw new WebhookOptionError(
        'OPTION_QUOTE_UNAVAILABLE',
        `已选中 ${symbol}，但没有可成交的实时报价。`,
        undefined,
        error.message,
      );
    });
  }
  if ('pending' in result && event.quantity !== undefined) {
    // The UI validates explicit quantities against the Demo catalog. Apply
    // the same lot filters before committing a webhook's exchange reservation.
    const instrument = await market.demo!.instrument(symbol);
    if (!instrument) throw new TradeError('PAPER_UNTRADEABLE');
    if (!validPaperSize(instrument, event.quantity))
      throw new TradeError('PAPER_INVALID_ORDER');
  }
  await tx.query(
    `INSERT INTO ${webhookEvents}(group_id,event_id,request,order_id,symbol,notify)
    SELECT id,$2,$3,$4,$5,webhook_notifications FROM ${groups} WHERE id=$1`,
    [group, event.eventId, event, id, symbol],
  );
  return { result, symbol };
}

export function paperWebhookReceiver(
  context: HookContext,
  get: () => PaperMarket,
  select: SelectPaperOption,
) {
  return async (group: string, request: Request) => {
    const token = /^Bearer ([\w-]{16})$/i.exec(
      request.headers.get('authorization') ?? '',
    )?.[1];
    const unauthorized = () =>
      Response.json({ code: 'UNAUTHORIZED' }, { status: 401 });
    if (!token || !z.uuid().safeParse(group).success) return unauthorized();
    const [account] = await context.database.query<
      { owner: string; secret: string }[]
    >(
      `SELECT g.user_id AS owner,g.webhook_secret AS secret FROM ${groups} g JOIN users u ON u.id=g.user_id
        WHERE g.id=$1 AND g.webhook_secret IS NOT NULL AND NOT COALESCE(u.banned,false)`,
      [group],
    );
    if (
      !account ||
      !context.secrets ||
      !timingSafeEqual(
        Buffer.from(token),
        Buffer.from(
          context.secrets.open(account.secret, 'paper-webhook:' + group),
        ),
      )
    )
      return unauthorized();
    await context.assertEnabled(account.owner);
    const parsed = eventSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success)
      return Response.json(
        {
          code: 'VALIDATION_ERROR',
          message: `请检查事件类型、标的、方向、数量和事件编号。reason 为可选文本，最多 ${paperReasonLimit} 字。`,
        },
        { status: 400 },
      );
    try {
      const market = get();
      const event = parsed.data;
      const attempt = (signal: AbortSignal) =>
        context.database.transaction((tx) =>
          submit(tx, market, select, account.owner, group, event, signal),
        );
      const { result, symbol } =
        event.action === 'open' && event.contract === 'option'
          ? await waitForWebhookOption(request.signal, attempt)
          : await attempt(request.signal);
      const receipt =
        'pending' in result ? await market.demo!.finish(result) : result;
      const info = {
        eventId: event.eventId,
        action: event.action,
        reason: event.reason,
        orderId: receipt.id,
        symbol,
      };
      return 'pending' in receipt
        ? Response.json({ ...info, status: 'pending' }, { status: 202 })
        : Response.json({
            ...info,
            status: 'filled',
            quantity: receipt.quantity,
            price: receipt.price,
          });
    } catch (error) {
      if (error instanceof WebhookOptionError)
        return Response.json(error.response(), { status: error.status });
      if (!(error instanceof TradeError)) throw error;
      return Response.json(
        { code: error.message, message: paperOrderMessages[error.message] },
        { status: error.status },
      );
    }
  };
}
