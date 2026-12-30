import assert from 'node:assert/strict';
import test from 'node:test';
import { DataSource } from 'typeorm';
import { UsageService } from '../apps/server/src/modules/usage/service.js';
import { CreateUsageRecords1780000012000 } from '../packages/db/src/migrations/1780000012000-create-usage-records.js';

test(
  'daily user stacks match calendar totals across time zones, filters and ranking limits',
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    // Use one connection so the temporary tables are private to this test.
    const database = await new DataSource({
      type: 'postgres',
      url: process.env.TEST_DATABASE_URL,
      extra: { max: 1, options: '-c search_path=pg_temp' },
    }).initialize();
    t.after(() => database.destroy());
    await database.query(`
      CREATE TEMP TABLE users (id text PRIMARY KEY, name text, username text);
      CREATE TEMP TABLE projects (id text PRIMARY KEY, name text);
      CREATE TEMP TABLE providers (id text PRIMARY KEY, name text);
      INSERT INTO users VALUES ('a', 'Alice', NULL), ('b', NULL, 'Bob');
    `);
    const runner = database.createQueryRunner();
    try {
      await new CreateUsageRecords1780000012000().up(runner);
    } finally {
      await runner.release();
    }
    await database.query(`
      INSERT INTO usage_records (id, created_at, finished_at, user_id, project_id, provider_id, model,
        thread_id, step_number, model_reference, duration_ms, total_tokens)
      SELECT gen_random_uuid(), ts::timestamptz, now(), actor, project, provider, model, 't', 0, 'm', ms, tokens
      FROM (VALUES
        ('2026-04-01 15:59Z', 'a', 'p', 'v', 'm', 10, 5),
        ('2026-04-01 16:00Z', 'a', 'p', 'v', 'm', 20, 20),
        ('2026-04-01 16:01Z', 'a', 'p', 'v', 'm', 30, 30),
        ('2026-04-01 16:02Z', 'b', 'p', 'v', 'm', 40, 50),
        ('2026-04-01 16:03Z', 'b', 'p', 'v', 'm', 50, NULL),
        ('2026-04-02 10:00Z', 'a', NULL, 'v', 'm', 10, 100),
        ('2026-04-02 10:00Z', 'a', 'p', 'x', 'm', 10, 200),
        ('2026-04-02 10:00Z', 'a', 'p', 'v', 'x', 10, 300),
        ('2026-04-02 16:00Z', 'c', 'p', 'v', 'm', 10, 400)
      ) AS sample(ts, actor, project, provider, model, ms, tokens)
    `);
    const usage = new UsageService(database);
    const query = {
      from: '2026-04-01',
      to: '2026-04-02',
      timezone: 'Asia/Shanghai',
      projectId: 'p',
      providerId: 'v',
      model: 'm',
    };
    const { totals, daily, userTrend } = await usage.summary(query);
    assert.deepEqual(await usage.calendar(query), { totals, daily });
    assert.equal(totals.averageDurationMs, 30);
    assert.equal(totals.reportedRequests, 4);
    assert.deepEqual(
      daily.map((day) => day.totalTokens),
      [5, 100],
    );
    assert.deepEqual(userTrend, [
      {
        id: 'a',
        name: 'Alice',
        totalTokens: 55,
        tokensByDate: { '2026-04-01': 5, '2026-04-02': 50 },
      },
      {
        id: 'b',
        name: 'Bob',
        totalTokens: 50,
        tokensByDate: { '2026-04-02': 50 },
      },
    ]);
    const utc = await usage.summary({ ...query, timezone: 'UTC', userId: 'a' });
    assert.deepEqual(
      utc.userTrend.map((user) => user.tokensByDate),
      [{ '2026-04-01': 55 }],
    );
    const empty = await usage.summary({ ...query, userId: 'missing' });
    assert.equal(empty.totals.requests, 0);
    assert.deepEqual(empty.daily, []);
    assert.deepEqual(empty.userTrend, []);

    await database.query(`
      INSERT INTO usage_records (id, created_at, finished_at, user_id, model,
        thread_id, step_number, model_reference, duration_ms, total_tokens)
      SELECT gen_random_uuid(), '2026-04-01 08:00Z', now(), 'former-' || i, 'm', 't', 0, 'm', 0, i
      FROM generate_series(1, 101) i
    `);
    const many = await usage.summary({
      from: query.from,
      to: query.from,
      timezone: query.timezone,
      projectId: '__none__',
    });
    assert.equal(many.users.length, 100);
    assert.equal(many.userTrend.length, 101);
    assert.equal(many.userTrend.at(-1)?.name, null);
    assert.equal(
      many.userTrend.reduce(
        (sum, user) => sum + user.tokensByDate[query.from],
        0,
      ),
      many.daily[0].totalTokens,
    );
    assert.deepEqual(
      (await usage.searchUsers({ search: 'LIC', page: 0 })).users.map(
        (user) => user.id,
      ),
      ['a'],
    );
    assert.deepEqual(
      (await usage.searchUsers({ search: 'bob', page: 0 })).users.map(
        (user) => user.id,
      ),
      ['b'],
    );
    assert.deepEqual(
      (await usage.searchUsers({ search: 'former-101', page: 0 })).users.map(
        (user) => user.id,
      ),
      ['former-101'],
    );
    await database.query(
      "INSERT INTO users SELECT 'id-' || i, 'Alice', 'user-' || i FROM generate_series(1, 30) i",
    );
    const first = await usage.searchUsers({ search: 'alice', page: 0 });
    const next = await usage.searchUsers({ search: 'alice', page: 1 });
    assert.ok(first.hasMore);
    assert.equal(next.hasMore, false);
    assert.equal(
      new Set([...first.users, ...next.users].map((user) => user.id)).size,
      31,
    );
    assert.equal(
      (await usage.searchUsers({ search: 'id-1', page: 0 })).users[0].id,
      'id-1',
    );
  },
);
