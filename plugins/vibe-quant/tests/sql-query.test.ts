import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RequestContext } from '@mastra/core/request-context';
import { noopObserve } from '@mastra/core/tools';
import {
  CompositeFilesystem,
  LocalFilesystem,
  Workspace,
} from '@mastra/core/workspace';
import type { PluginContext } from '@app/plugin-sdk/server';
import { createQuantMastra } from '../mastra/index.js';
import type { QuantDependencies } from '../mastra/tools/context.js';
import { ClickHouseClient } from '../server/clickhouse-client.js';

// Hono replaces the global constructor, while Node fetch keeps returning native responses.
function simulateServerResponse(t: TestContext) {
  const NativeResponse = globalThis.Response;
  globalThis.Response = class extends NativeResponse {};
  t.after(() => {
    globalThis.Response = NativeResponse;
  });
  return NativeResponse;
}

async function fixture(workspace?: Workspace) {
  let role = 'admin';
  const config = {
    clickhouseUrl: 'http://127.0.0.1:8123',
  } as QuantDependencies['config'];
  const context = {
    assertEnabled: async () => {},
    database: { query: async () => [{ role, banned: false }] },
  } as unknown as PluginContext;
  const registered = createQuantMastra(
    context,
    () => ({ config }) as QuantDependencies,
  ).tools.find((tool) => tool.id === 'plugin_vibe_quant_sql_query');
  assert.ok(registered);
  const [tool] = await registered.getTools();
  assert.ok('execute' in tool && tool.execute);
  const requestContext = new RequestContext();
  requestContext.set('userId', 'alice');
  requestContext.set('isAdmin', true); // Ignore model- or caller-supplied roles.
  return {
    config,
    role: (value: string) => {
      role = value;
    },
    query: (
      sql: string,
      options: { signal?: AbortSignal; save_path?: string } = {},
    ) =>
      tool.execute!(
        { sql, save_path: options.save_path },
        {
          requestContext,
          workspace,
          abortSignal: options.signal,
          observe: noopObserve,
        },
      ),
  };
}

test('SQL execution checks the trusted role and passes cancellation to ClickHouse', async (t) => {
  const f = await fixture();
  const started = Promise.withResolvers<AbortSignal>();
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    (_url: URL, init: RequestInit) => {
      const signal = init.signal!;
      started.resolve(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    },
  );
  f.role('user');
  assert.equal((await f.query('SHOW TABLES')).error, 'SQL_ADMIN_REQUIRED');
  f.role('admin');
  assert.equal((await f.query('DROP TABLE bars')).error, 'INVALID_SQL');
  assert.equal(fetch.mock.callCount(), 0);
  const abort = new AbortController();
  const pending = f.query('SHOW TABLES', { signal: abort.signal });
  const requestSignal = await started.promise;
  abort.abort();
  assert.equal((await pending).message, '用户中止了操作');
  assert.ok(requestSignal.aborted);
});

test('invalid relative paths and extensions fail before querying ClickHouse', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'quant-sql-path-'));
  const outside = await mkdtemp(join(tmpdir(), 'quant-sql-outside-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const workspace = new Workspace({
    filesystem: new LocalFilesystem({ basePath: root, contained: true }),
  });
  await workspace.init();
  t.after(() => workspace.destroy());
  await symlink(outside, join(root, 'link'));
  const f = await fixture(workspace);
  const fetch = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('unexpected query');
  });
  for (const path of ['table', 'reports/file.xlsx', 'rows.csv.gz', 'output.']) {
    assert.equal(
      (await f.query('SHOW TABLES', { save_path: path })).error,
      'UNSUPPORTED_EXPORT_FORMAT',
    );
  }
  for (const path of [
    '',
    '/file.csv',
    '../file.json',
    'path/../../file.csv',
    'C:/file.csv',
    'link/path/out.csv',
  ]) {
    assert.equal(
      (await f.query('SHOW TABLES', { save_path: path })).error,
      'INVALID_EXPORT_PATH',
    );
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await readdir(outside), []);
});

test('inline output preserves small results and bounds escaped text including the truncation marker', async (t) => {
  const f = await fixture();
  const NativeResponse = simulateServerResponse(t);
  const meta = [{ name: 'note', type: 'String' }];
  let note = '短文本';
  t.mock.method(globalThis, 'fetch', () =>
    NativeResponse.json(
      { meta, data: note ? [[note]] : [] },
      { headers: { 'X-ClickHouse-Format': 'JSONCompact' } },
    ),
  );
  assert.deepEqual(structuredClone(await f.query('SELECT note')), {
    columns: meta,
    rows: [[note]],
    row_count: 1,
  });
  note = '';
  assert.deepEqual(structuredClone(await f.query('SELECT note LIMIT 0')), {
    columns: meta,
    rows: [],
    row_count: 0,
  });
  note = '汉😀"\n\\'.repeat(2200);
  const result = await f.query('SELECT note');
  assert.equal(result.truncated, true);
  assert.match(result.preview, /汉😀/);
  assert.ok(JSON.stringify(result).length <= 4000);
});

test('export uses the project attachment mount and removes partial output after a failed stream', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'quant-sql-mount-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = new Workspace({
    filesystem: new CompositeFilesystem({
      mounts: { '/.uploads': new LocalFilesystem({ basePath: root }) },
    }),
  });
  await workspace.init();
  t.after(() => workspace.destroy());
  const f = await fixture(workspace);
  const NativeResponse = simulateServerResponse(t);
  const headers = {
    'X-ClickHouse-Format': 'CSVWithNames',
    'X-ClickHouse-Summary': '{"result_rows":"1"}',
  };
  let fail = false;
  t.mock.method(globalThis, 'fetch', (url: URL) => {
    assert.equal(url.searchParams.get('default_format'), 'CSVWithNames');
    assert.equal(url.searchParams.get('result_overflow_mode'), 'throw');
    if (!fail) return new NativeResponse('"value"\n1\n', { headers });
    return new NativeResponse(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('"value"\n'));
        },
        pull(controller) {
          controller.error(new Error('interrupted'));
        },
      }),
      { headers },
    );
  });
  const options = { save_path: './.uploads/报表/行情.CSV' };
  assert.equal(
    (await (await fixture()).query('SELECT 1', options)).error,
    'SQL_EXPORT_UNAVAILABLE',
  );
  const saved = structuredClone(await f.query('SELECT 1', options));
  assert.equal(await readFile(saved.file_path, 'utf8'), '"value"\n1\n');
  assert.equal(saved.file_path, join(root, '报表', '行情.CSV'));
  assert.match(saved.sample, /value/);
  assert.equal(
    (await f.query('SELECT 1', options)).error,
    'SQL_EXPORT_FILE_EXISTS',
  );
  fail = true;
  assert.equal(
    (await f.query('SELECT 1', { save_path: '.uploads/报表/failed.csv' }))
      .error,
    'SQL_EXPORT_FAILED',
  );
  assert.deepEqual(await readdir(root), ['报表']);
  assert.deepEqual(await readdir(join(root, '报表')), ['行情.CSV']);
});

test(
  'registered SQL tool lists both databases, describes tables and queries rows with read-only limits',
  {
    skip: process.env.QUANT_INTEGRATION !== '1',
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'quant-sql-export-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspace = new Workspace({
      filesystem: new LocalFilesystem({ basePath: root, contained: true }),
    });
    await workspace.init();
    t.after(() => workspace.destroy());
    const f = await fixture(workspace);
    const prefix = 'quant_sql_' + randomUUID().replaceAll('-', '');
    const config = Object.assign(f.config, {
      clickhouseUrl:
        'http://127.0.0.1:' +
        (process.env.QUANT_CLICKHOUSE_TEST_PORT || '18124'),
      clickhouseUser: process.env.QUANT_CLICKHOUSE_TEST_USER || 'test',
      clickhousePassword:
        process.env.QUANT_CLICKHOUSE_TEST_PASSWORD || 'test-only-local',
      clickhouseDatabase: prefix,
      newsDatabase: prefix + '_news',
    });
    const client = new ClickHouseClient(config);
    for (const [db, table] of [
      [prefix, 'prices'],
      [config.newsDatabase, 'articles'],
    ]) {
      await client.request('CREATE DATABASE ' + db);
      t.after(() => client.request('DROP DATABASE ' + db));
      await client.request(
        'CREATE TABLE ' + db + '.' + table + ' (value UInt32) ENGINE = Memory',
      );
      await client.request('INSERT INTO ' + db + '.' + table + ' VALUES (7)');
    }
    const { query } = f;
    assert.deepEqual((await query('SHOW TABLES')).rows, [['prices']]);
    assert.deepEqual(
      (await query('SHOW TABLES FROM {news_db:Identifier}')).rows,
      [['articles']],
    );
    assert.deepEqual(
      (
        await query(
          'SELECT database, name FROM system.tables WHERE database IN ({market_db:String}, {news_db:String}) ORDER BY database, name',
        )
      ).rows,
      [
        [prefix, 'prices'],
        [config.newsDatabase, 'articles'],
      ],
    );
    assert.deepEqual(
      (await query('DESCRIBE TABLE prices')).rows[0].slice(0, 2),
      ['value', 'UInt32'],
    );
    const sum = await query(
      '/* totals */ WITH 2 AS multiplier SELECT sum(value * multiplier) AS total FROM prices;',
    );
    assert.deepEqual(sum.columns, [{ name: 'total', type: 'UInt64' }]);
    assert.deepEqual(sum.rows, [['14']]);
    assert.equal(sum.row_count, 1);
    assert.deepEqual((await query("SELECT getSetting('readonly')")).rows, [
      [1],
    ]);
    assert.equal(
      (await query('SELECT 1 SETTINGS readonly = 0')).error,
      'SQL_QUERY_FAILED',
    );
    assert.equal((await query('SELECT 1; SELECT 2')).error, 'SQL_QUERY_FAILED');
    for (const sql of [
      'SELECT number FROM numbers(501)',
      "SELECT repeat('a', 140000) AS note",
      "SELECT repeat('汉字😀', 2000) AS note",
    ]) {
      const preview = await query(sql);
      assert.equal(preview.truncated, true);
      assert.ok(preview.preview.length > 0);
      assert.ok(JSON.stringify(preview).length <= 4000);
    }
    assert.deepEqual(await readdir(root), []);
    const exported = await query(
      "SELECT number, repeat('a', 512) AS note FROM numbers(750) ORDER BY number",
      { save_path: 'nested/行情.JSON' },
    );
    assert.equal(exported.row_count, 750);
    assert.equal(exported.rows, undefined);
    assert.equal(exported.file_path, join(root, 'nested', '行情.JSON'));
    assert.ok(exported.sample.startsWith('["0",'));
    assert.ok(exported.sample.length < 300);
    const file = await readFile(exported.file_path);
    assert.equal(file.length, exported.size_bytes);
    const saved = JSON.parse(file.toString('utf8'));
    assert.deepEqual(
      saved.meta.map((col: { name: string }) => col.name),
      ['number', 'note'],
    );
    assert.equal(saved.data.length, 750);
    assert.deepEqual(saved.data[749], ['749', 'a'.repeat(512)]);
    const csv = await query(
      "SELECT concat('汉,字', char(34), char(10), '末行') AS note",
      { save_path: 'results.csv' },
    );
    assert.equal(csv.row_count, 1);
    assert.equal(
      await readFile(csv.file_path, 'utf8'),
      '"note"\n"汉,字""\n末行"\n',
    );
    const empty = await query('SELECT value FROM prices LIMIT 0', {
      save_path: 'empty.csv',
    });
    assert.equal(empty.row_count, 0);
    assert.equal(await readFile(empty.file_path, 'utf8'), '"value"\n');
    assert.equal(
      (
        await query('SELECT value FROM missing_table', {
          save_path: 'missing.json',
        })
      ).error,
      'SQL_QUERY_FAILED',
    );
    assert.deepEqual((await readdir(root)).sort(), [
      'empty.csv',
      'nested',
      'results.csv',
    ]);
    const large = await query(
      "SELECT number, repeat('xy', 510) AS note FROM numbers(70000)",
      { save_path: 'nested/large.csv' },
    );
    assert.ok(!large.error, JSON.stringify(large));
    assert.equal(large.row_count, 70000);
    assert.ok(large.size_bytes > 64 * 1024 * 1024);
    assert.equal(
      large.size_bytes,
      (await stat(join(root, 'nested', 'large.csv'))).size,
    );
    assert.match(large.sample, /xyxy/);
    assert.ok(JSON.stringify(large).length < 1500);
    assert.equal(
      (await query('SELECT 1 FORMAT CSV')).error,
      'SQL_RESULT_FORMAT',
    );
  },
);
