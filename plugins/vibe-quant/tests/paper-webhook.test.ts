import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import { DataSource } from 'typeorm';
import type { PluginContext } from '@app/plugin-sdk/server';
import type { PluginService } from '../../../apps/server/src/modules/plugins/service.js';
import { PluginError } from '../../../apps/server/src/modules/plugins/service.js';
import { pluginRoutes } from '../../../apps/server/src/modules/plugins/routes.js';
import { SecretBox } from '../../../apps/server/src/lib/secret-box.js';
import {
  defaultPaperSettings,
  paperReasonLimit,
  type PaperRecordsPage,
} from '../paper-trading.js';
import type { Instrument, Quote } from '../shared.js';
import database from '../server/database.js';
import { paperTradingRoutes } from '../server/paper-trading/routes.js';
import { paperWebhookReceiver } from '../server/paper-trading/webhook.js';
import { selectedOption } from '../server/paper-trading/webhook-option.js';
import { publishWebhookResults } from '../server/paper-trading/webhook-notifications.js';
import {
  groups,
  fills,
  type PaperMarket,
} from '../server/paper-trading/orders.js';
import {
  PaperWebhookActions1797811200000,
  webhookEvents,
} from '../server/paper-trading/migration.js';
import { demoExchangeFixture } from './demo-exchange-fixture.js';

const url = process.env.QUANT_PAPER_TEST_DATABASE_URL;
test(
  'account webhook through the host, market execution, replay and result notifications',
  { skip: !url },
  async (t) => {
    const admin = await new DataSource({ type: 'postgres', url }).initialize();
    const schema = 'hook_' + randomUUID().replaceAll('-', '');
    await admin.query('CREATE SCHEMA ' + schema);
    const db = await new DataSource({
      type: 'postgres',
      url,
      extra: { options: '-c search_path=' + schema },
    }).initialize();
    t.after(async () => {
      await db.destroy();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.destroy();
    });
    await db.query('CREATE TABLE users (id text PRIMARY KEY,banned boolean)');
    await db.query("INSERT INTO users(id) VALUES ('alice'),('bob')");
    const runner = db.createQueryRunner();
    try {
      for (const Migration of database.migrations.filter((m) =>
        /^(Paper|BinanceDemo)/.test(m.name),
      ))
        await new Migration().up(runner);
    } finally {
      await runner.release();
    }
    const fixture = demoExchangeFixture(db);
    const stock = 'SSE.600000',
      main = 'KQ.m@CFFEX.IM',
      near = 'NEAR@CFFEX.IM',
      future = 'CFFEX.IM2612',
      option = 'CFFEX.MO2612-P-7000';
    let underlying = future;
    let nearContract = future;
    const market: PaperMarket = {
      config: { engine: 'tqsdk', binanceEnabled: true },
      demo: fixture.broker,
      state: {
        async instrument(_engine, symbol) {
          const kind =
            symbol === stock
              ? 'stock'
              : symbol === option
                ? 'option'
                : 'future';
          return {
            symbol,
            name: symbol,
            kind,
            volumeMultiple: 1,
            priceTick: 1,
            expired: false,
          } as Instrument;
        },
      },
      store: {
        table: (name) => name,
        async rows() {
          return [];
        },
        async orderBooks() {
          return [];
        },
        async quotes(_engine, symbols) {
          return symbols.map(
            (symbol) =>
              ({
                symbol,
                last: 10,
                time: Date.now() / 1000,
                underlying:
                  symbol === main
                    ? underlying
                    : symbol === near
                      ? nearContract
                      : '',
              }) as Quote,
          );
        },
      },
    };
    const deliveries: { eventId: string; userId: string; title: string }[] = [];
    let enabled = true;
    const context = {
      id: 'vibe-quant',
      database: db,
      secrets: new SecretBox('test', 'paper-webhook'),
      notifications: {
        publish: async (input) => {
          deliveries.push(input);
        },
      },
      assertEnabled: async (owner) => {
        assert.equal(owner, 'alice');
        if (!enabled) throw new PluginError('PLUGIN_DISABLED', 409);
      },
    } satisfies Omit<PluginContext, 'runtime'>;
    let selections = 0;
    let noTrades = false;
    let onSelect: (() => void) | undefined;
    const receive = paperWebhookReceiver(
      context,
      () => market,
      async (owner, source, side, quantity, time) => {
        assert.equal(owner, 'alice');
        assert.equal(source, future);
        assert.equal(side, 'short');
        selections++;
        onSelect?.();
        if (noTrades)
          return selectedOption(
            { available: true, rejections: { put: { NO_TRADES: 2 } } },
            source,
            side,
            quantity,
            time,
          );
        return option;
      },
    );
    const api = new Hono().route(
      '/paper-trading',
      paperTradingRoutes(db, () => market, undefined, context.secrets),
    );
    const app = pluginRoutes(
      {
        api: {
          getSession: async ({ headers }: { headers: Headers }) => {
            const id = headers.get('user');
            return id ? { user: { id } } : null;
          },
        },
      } as Parameters<typeof pluginRoutes>[0],
      {
        definitions: [{ manifest: { id: 'vibe-quant' } }],
        api: () => api,
        webhook: () => receive,
        assertAccessible: async () => {},
      } as unknown as PluginService,
      ['http://local'],
    );
    const request = async (
      path: string,
      body: unknown,
      headers: Record<string, string> = {},
    ) => {
      const res = await app.request('/vibe-quant' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };
    const ownerHeaders = { user: 'alice', origin: 'http://local' };
    const make = async (name: string, crypto = false) => {
      const created = await request(
        '/paper-trading/groups',
        crypto
          ? {
              name,
              settings: { accountType: 'crypto', leverage: 2 },
              credentials: fixture.credentials,
            }
          : { name, settings: defaultPaperSettings },
        ownerHeaders,
      );
      assert.equal(created.status, 201);
      return created.body.id as string;
    };
    const account = await make('domestic'),
      crypto = await make('crypto', true);
    const configure = (
      id: string,
      settings: object = {},
      headers: Record<string, string> = ownerHeaders,
    ) => request('/paper-trading/groups/' + id + '/webhook', settings, headers);
    const [settings, again] = await Promise.all([
      configure(account),
      configure(account),
    ]);
    assert.equal(settings.status, 200);
    assert.deepEqual(again.body, settings.body);
    const key = settings.body.secret;
    assert.match(key, /^[\w-]{16}$/);
    assert.equal(settings.body.notifications, false);
    const otherKey = (await configure(crypto)).body.secret;
    assert.notEqual(key, otherKey);
    assert.equal((await configure(account, {}, {})).status, 401);
    assert.equal((await configure(account, {}, { user: 'alice' })).status, 403);
    assert.equal(
      (await configure(account, {}, { ...ownerHeaders, user: 'bob' })).status,
      404,
    );
    const send = (id: string, token: string, body: object) =>
      request('/webhooks/' + id, body, { authorization: 'Bearer ' + token });
    const recordFor = async (group: string, orderId: string) => {
      const response = await app.request(
        '/vibe-quant/paper-trading/groups/' + group + '/records',
        { headers: ownerHeaders },
      );
      assert.equal(response.status, 200);
      const { records } = (await response.json()) as PaperRecordsPage;
      const record = records.find(({ fill }) => fill.id === orderId);
      assert.ok(record);
      return record;
    };
    await t.test(
      'upgrades existing events and never redirects a closed ID to another matching lot',
      async () => {
        const first = {
          eventId: 'old-first',
          action: 'open',
          symbol: main,
          side: 'long',
          quantity: 1,
        };
        const second = { ...first, eventId: 'old-second' };
        const legacyExit = {
          eventId: 'old-exit',
          action: 'close',
          openEventId: first.eventId,
        };
        const opened = await send(account, key, second);
        assert.equal(opened.status, 200);
        assert.equal((await send(account, key, first)).status, 200);
        const exited = await send(account, key, legacyExit);
        assert.equal(exited.status, 200);
        // Round-trip the populated table through the old (group_id, event_id) key.
        const migration = new PaperWebhookActions1797811200000();
        await db.transaction(async (tx) => {
          await migration.down(tx.queryRunner!);
          await migration.up(tx.queryRunner!);
        });
        assert.deepEqual(await send(account, key, second), opened);
        assert.deepEqual(await send(account, key, legacyExit), exited);
        assert.equal(
          (await send(account, key, { ...first, action: 'close' })).body.code,
          'PAPER_POSITION_CHANGED',
        );
        const close = { eventId: second.eventId, action: 'close' };
        const closed = await send(account, key, close);
        assert.equal(closed.status, 200);
        assert.equal('reason' in closed.body, false);
        assert.deepEqual(
          await send(account, key, { ...close, reason: '  ' }),
          closed,
        );
      },
    );
    const open = {
      eventId: 'a',
      action: 'open',
      symbol: main,
      side: 'short',
      contract: 'option',
      quantity: 3,
      reason: '价格跌破前一日低点',
    };
    for (const reason of [42, 'a\0b', '字'.repeat(paperReasonLimit + 1)])
      assert.equal((await send(account, key, { ...open, reason })).status, 400);
    assert.equal((await send(crypto, key, open)).status, 401);
    assert.equal(
      (await request('/webhooks/' + account, { ...open, secret: key })).status,
      401,
    );
    assert.equal(
      (await send(account, key, { ...open, secret: key })).status,
      400,
    );
    assert.equal(
      (await request('/webhooks/' + account, open, ownerHeaders)).status,
      401,
    );
    enabled = false;
    assert.equal((await send(account, key, open)).body.code, 'PLUGIN_DISABLED');
    enabled = true;
    await configure(account, { notifications: true });
    const [opened, duplicate] = await Promise.all([
      send(account, key, { ...open, reason: '  ' + open.reason + '  ' }),
      send(account, key, open),
    ]);
    assert.equal(opened.status, 200);
    assert.deepEqual(opened, duplicate);
    assert.equal(selections, 1);
    assert.equal(opened.body.symbol, option);
    assert.equal(opened.body.reason, open.reason);
    assert.equal(
      (await send(account, key, { ...open, quantity: 2 })).body.code,
      'PAPER_ORDER_CONFLICT',
    );
    const another = { ...open, eventId: 'b' };
    await send(account, key, another);
    const close = {
      eventId: open.eventId,
      action: 'close',
      quantity: 2,
      reason: '触及第一目标，部分止盈',
    };
    const bySymbol = {
      eventId: 'd',
      action: 'close',
      symbol: main,
      contract: 'option',
      side: 'short',
    };
    assert.equal(
      (await send(account, key, bySymbol)).body.code,
      'WEBHOOK_OPEN_EVENT_REQUIRED',
    );
    assert.equal(
      (await send(account, key, { eventId: 'missing', action: 'close' })).body
        .code,
      'PAPER_POSITION_CHANGED',
    );
    assert.equal(
      (await send(account, key, { ...close, openEventId: 'b' })).body.code,
      'PAPER_ORDER_CONFLICT',
    );
    underlying = 'CFFEX.IM2701';
    const [closed, repeated] = await Promise.all([
      send(account, key, close),
      send(account, key, close),
    ]);
    assert.equal(closed.status, 200);
    assert.equal(closed.body.quantity, 2);
    assert.equal(closed.body.eventId, opened.body.eventId);
    assert.equal(opened.body.action, 'open');
    assert.equal(closed.body.action, 'close');
    assert.equal(closed.body.reason, close.reason);
    assert.notEqual(closed.body.orderId, opened.body.orderId);
    assert.deepEqual(closed, repeated);
    assert.deepEqual(await send(account, key, open), opened);
    assert.equal(
      (await send(account, key, { ...close, quantity: 1 })).body.code,
      'PAPER_ORDER_CONFLICT',
    );
    assert.equal(
      (await send(account, key, { ...close, reason: '更改说明' })).body.code,
      'PAPER_ORDER_CONFLICT',
    );
    // A separate legacy close can still address the remainder of the first lot.
    assert.equal(
      (
        await send(account, key, {
          eventId: 'rest',
          action: 'close',
          openEventId: open.eventId,
          reason: '收盘前平仓',
        })
      ).body.quantity,
      1,
    );
    assert.equal((await send(account, key, bySymbol)).body.symbol, option);
    const record = await recordFor(account, opened.body.orderId);
    assert.equal(record.fill.reason, open.reason);
    assert.deepEqual(
      record.exits.map((exit) => exit.reason),
      [close.reason, '收盘前平仓'],
    );
    assert.equal(selections, 2);
    const fut = { ...open, symbol: main, eventId: 'main', contract: 'future' };
    assert.equal((await send(account, key, fut)).body.symbol, underlying);
    underlying = future;
    assert.equal(
      (
        await send(account, key, {
          eventId: fut.eventId,
          action: 'close',
        })
      ).body.symbol,
      'CFFEX.IM2701',
    );
    await publishWebhookResults(context);
    const count = deliveries.length;
    assert.equal(count, 7);
    assert.equal(new Set(deliveries.map((d) => d.eventId)).size, count);
    assert.ok(deliveries.every((d) => d.userId === 'alice'));
    await publishWebhookResults(context);
    assert.equal(deliveries.length, count);
    await configure(account, { notifications: false });
    const buy = {
      eventId: 'shares',
      action: 'open',
      symbol: stock,
      side: 'long',
      quantity: 100,
    };
    assert.equal(
      (await send(account, key, { ...buy, quantity: 1 })).body.code,
      'PAPER_INVALID_ORDER',
    );
    assert.equal(
      (await send(account, key, { ...buy, side: 'short' })).body.code,
      'PAPER_INVALID_ORDER',
    );
    assert.equal((await send(account, key, buy)).status, 200);
    assert.equal(
      (
        await send(account, key, {
          eventId: buy.eventId,
          action: 'close',
        })
      ).body.code,
      'PAPER_STOCK_T1',
    );
    await publishWebhookResults(context);
    assert.equal(deliveries.length, count);
    const spot = {
      ...buy,
      eventId: 'spot',
      symbol: 'BINANCE.BTCUSDT',
      quantity: 0.01,
    };
    assert.equal(
      (await send(account, key, spot)).body.code,
      'PAPER_ACCOUNT_TYPE_MISMATCH',
    );
    assert.equal(
      (await send(crypto, otherKey, { ...spot, side: 'short' })).body.code,
      'PAPER_INVALID_ORDER',
    );
    assert.equal(
      (await send(crypto, otherKey, { ...spot, leverage: 2 })).body.code,
      'PAPER_INVALID_ORDER',
    );
    assert.equal(
      (await send(crypto, otherKey, { ...spot, quantity: 0.0011 })).body.code,
      'PAPER_INVALID_ORDER',
    );
    assert.equal((await send(crypto, otherKey, spot)).body.status, 'filled');
    assert.equal(
      (
        await send(crypto, otherKey, {
          eventId: spot.eventId,
          action: 'close',
          openEventId: spot.eventId,
        })
      ).status,
      200,
    );
    fixture.behavior.loseReply = true;
    const perp = {
      ...spot,
      eventId: 'perp',
      symbol: 'BINANCE.BTCUSDT-PERP',
      side: 'short',
      leverage: 3,
      reason: '下破支撑位',
    };
    await configure(crypto, { notifications: true });
    const pending = await send(crypto, otherKey, perp);
    assert.equal(pending.status, 202);
    assert.equal(pending.body.reason, perp.reason);
    await publishWebhookResults(context);
    assert.equal(deliveries.length, count);
    await db.query(
      "UPDATE plugin_vibe_quant_demo_orders SET due=now() WHERE state='sent'",
    );
    await fixture.broker.process();
    assert.equal((await send(crypto, otherKey, perp)).body.status, 'filled');
    await publishWebhookResults(context);
    assert.equal(deliveries.length, count + 1);
    assert.equal(fixture.placed.size, 3);
    const exitPerp = {
      eventId: perp.eventId,
      action: 'close',
      reason: '信号反转',
    };
    const exit = await send(crypto, otherKey, exitPerp);
    assert.equal(exit.body.status, 'filled');
    assert.deepEqual(await send(crypto, otherKey, exitPerp), exit);
    assert.equal(fixture.placed.size, 4);
    const settled = await recordFor(crypto, pending.body.orderId);
    assert.equal(settled.fill.reason, perp.reason);
    assert.equal(settled.exits[0].reason, exitPerp.reason);
    assert.ok(fixture.requests.every(({ params }) => !params.has('reason')));
    fixture.behavior.reject = true;
    const rejected = { ...spot, eventId: 'broker-rejection' };
    const rejection = await send(crypto, otherKey, rejected);
    assert.equal(rejection.status, 409);
    assert.deepEqual(await send(crypto, otherKey, rejected), rejection);
    await publishWebhookResults(context);
    assert.equal(
      deliveries.filter((d) => d.title.includes('开仓失败')).length,
      1,
    );
    assert.ok(
      fixture.requests.some(
        (r) =>
          r.path === '/fapi/v1/leverage' && r.params.get('leverage') === '3',
      ),
    );
    assert.ok(
      fixture.requests.some(
        (r) =>
          r.path === '/fapi/v1/order' && r.params.get('reduceOnly') === 'true',
      ),
    );
    const [persisted] = await db.query(
      `SELECT webhook_secret, (SELECT request FROM ${webhookEvents} WHERE group_id=$1 AND event_id='a' AND action='open') AS request FROM ${groups} WHERE id=$1`,
      [account],
    );
    assert.notEqual(persisted.webhook_secret, key);
    assert.equal('secret' in persisted.request, false);
    await db.query(`DELETE FROM ${fills} WHERE group_id=$1`, [account]);
    assert.equal(
      (await send(account, key, open)).body.code,
      'WEBHOOK_RECORD_CLEARED',
    );
    assert.equal(
      (await send(account, key, close)).body.code,
      'WEBHOOK_RECORD_CLEARED',
    );
    await t.test(
      'an option timeout records no fill or event and returns the exact reason',
      async (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        const event = { ...open, eventId: 'late' };
        noTrades = true;
        onSelect = () => t.mock.timers.tick(30000);
        const failure = await send(account, key, event);
        assert.equal(failure.status, 409);
        assert.equal(failure.body.code, 'WEBHOOK_OPTION_UNAVAILABLE');
        assert.equal(failure.body.reason, 'NO_TRADES');
        assert.deepEqual(failure.body.rejections, { NO_TRADES: 2 });
        assert.match(failure.body.message, /30 秒.*IM2612.*看跌.*无成交/);
        assert.deepEqual(
          await db.query(`SELECT id FROM ${fills} WHERE group_id=$1`, [
            account,
          ]),
          [],
        );
        assert.deepEqual(
          await db.query(
            `SELECT order_id FROM ${webhookEvents} WHERE group_id=$1 AND event_id=$2`,
            [account, event.eventId],
          ),
          [],
        );
        onSelect = undefined;
        noTrades = false;
      },
    );
    await t.test(
      'the account is unlocked between attempts and a concurrent replay fills only once',
      async () => {
        const event = { ...open, eventId: 'late' };
        const before = selections;
        noTrades = true;
        const selected = new Promise<void>((resolve) => {
          onSelect = resolve;
        });
        const waiting = send(account, key, event);
        await selected;
        // A separate transaction must be able to lock this same account before the next poll.
        await db.transaction(async (tx) => {
          await tx.query("SET LOCAL lock_timeout='1s'");
          await tx.query(`SELECT id FROM ${groups} WHERE id=$1 FOR UPDATE`, [
            account,
          ]);
        });
        noTrades = false;
        onSelect = undefined;
        const replay = await send(account, key, event);
        assert.equal(replay.status, 200);
        assert.deepEqual(await waiting, replay);
        assert.equal(selections, before + 2);
        assert.equal(
          (
            await db.query(`SELECT id FROM ${fills} WHERE group_id=$1`, [
              account,
            ])
          ).length,
          1,
        );
      },
    );
    await t.test(
      'rechecks both main and execution quotes before filling an option',
      async (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        const before = selections;
        const quotes = market.store.quotes;
        const missing = [main, option];
        t.mock.method(
          market.store,
          'quotes',
          async (...args: Parameters<typeof quotes>) => {
            if (args[1][0] === missing[0]) {
              missing.shift();
              t.mock.timers.tick(3000);
              return [];
            }
            return quotes(...args);
          },
        );
        const event = { ...open, eventId: 'quotes' };
        assert.equal(
          (await send(account, key, { ...event, quantity: 0.5 })).body.code,
          'PAPER_INVALID_ORDER',
        );
        assert.equal(
          (await send(account, key, { ...event, contract: 'future' })).body
            .code,
          'PAPER_UNTRADEABLE',
        );
        missing.unshift(main);
        const filled = await send(account, key, event);
        assert.equal(filled.body.symbol, option);
        assert.equal(filled.body.status, 'filled');
        assert.deepEqual(missing, []);
        assert.equal(selections, before + 2);
        assert.deepEqual(await send(account, key, event), filled);
      },
    );
    await t.test(
      'near-month futures and options use the live near mapping and close the original fill after rollover',
      async () => {
        underlying = 'CFFEX.IM2703';
        const before = selections;
        for (const contract of ['future', 'option', undefined]) {
          nearContract = future;
          const event = {
            ...open,
            eventId: 'near-' + (contract ?? 'default'),
            symbol: near,
            contract,
            quantity: 1,
          };
          const filled = await send(account, key, event);
          assert.equal(filled.status, 200);
          assert.equal(
            filled.body.symbol,
            contract === 'option' ? option : future,
          );
          nearContract = 'CFFEX.IM2701';
          assert.deepEqual(await send(account, key, event), filled);
          const exit = await send(account, key, {
            action: 'close',
            eventId: event.eventId,
          });
          assert.equal(exit.status, 200);
          assert.equal(exit.body.symbol, filled.body.symbol);
        }
        assert.equal(selections, before + 1);
        for (const invalid of [
          '',
          main,
          near,
          'CFFEX.IF2612',
          'KQ.i@CFFEX.IM',
        ]) {
          nearContract = invalid;
          const rejected = await send(account, key, {
            ...fut,
            symbol: near,
            eventId: 'invalid-near',
          });
          assert.equal(rejected.body.code, 'PAPER_UNTRADEABLE');
        }
      },
    );
    await db.query("UPDATE users SET banned=true WHERE id='alice'");
    assert.equal((await send(account, key, open)).status, 401);
    await db.query(`DELETE FROM ${groups} WHERE id=$1`, [account]);
    assert.equal((await send(account, key, open)).status, 401);
  },
);
