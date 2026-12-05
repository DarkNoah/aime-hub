import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DataSource } from 'typeorm';
import { ChatSearchText1780000052000 } from '../../../../../packages/db/src/migrations/1780000052000-chat-search-text.js';
import { PluginAccessService } from '../plugins/access.js';
import { ThreadSearchService } from './search.js';

test(
  'search returns one visible thread with a literal excerpt from its latest matching text',
  {
    skip: !process.env.TEST_DATABASE_URL,
  },
  async (t) => {
    const schema = 'thread_search_' + randomUUID().replaceAll('-', '');
    const db = await new DataSource({
      type: 'postgres',
      url: process.env.TEST_DATABASE_URL,
      extra: { options: '-c search_path=' + schema },
      migrations: [ChatSearchText1780000052000],
      schema,
    }).initialize();
    t.after(async () => {
      try {
        await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await db.destroy();
      }
    });
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.runMigrations();
    await db.query(`
    CREATE TABLE users (id text, role text, banned boolean);
    INSERT INTO users VALUES ('alice','user',false),('admin','admin',false);
    CREATE TABLE projects (id text, deleted_at timestamp);
    CREATE TABLE project_members (user_id text, project_id text, deleted_at timestamp);
    INSERT INTO projects VALUES ('visible',null),('removed',null),('deleted',now());
    INSERT INTO project_members VALUES ('alice','visible',null),('alice','removed',now()),('alice','deleted',null);
    CREATE TABLE plugin_installations (id text, access jsonb, access_revision int);
    INSERT INTO plugin_installations VALUES ('granted','{"mode":"all","userIds":[]}',1),
      ('private','{"mode":"selected","userIds":[]}',1);
    CREATE TABLE mastra_threads (id text PRIMARY KEY, "resourceId" text, title text, metadata jsonb, "updatedAt" timestamp DEFAULT now());
    CREATE TABLE mastra_messages (id text, thread_id text, "resourceId" text, role text, type text,
      content text, "createdAt" timestamp DEFAULT now());
    INSERT INTO mastra_threads (id,"resourceId",title,metadata) VALUES
      ('body','user:alice','历史问题',null),('title','user:alice','工单 %_ABC','{}'),
      ('project','project:visible','其他话题','{}'),('plugin','user:alice','%_ABC','{"plugin":"granted"}'),
      ('other','user:bob','%_ABC','{}'),('former','project:removed','%_ABC','{}'),('deleted','project:deleted','%_ABC','{}'),
      ('denied','user:alice','%_ABC','{"plugin":"private"}'),('workspace','user:alice','%_ABC','{"workspacePlugin":"private"}'),
      ('archived','user:alice','%_ABC','{"archivedAt":"today"}'),('judge','user:alice','%_ABC','{"goalJudge":true}'),
      ('room','user:alice','%_ABC','{"groupChat":{"roomId":"r","memberId":"m","role":"bot"}}'),
      ('internal','system:automations','%_ABC','{"automation":{}}'),
      ('schedule','system:automations','%_ABC','{"automation":{"visible":true}}'),
      ('hidden','user:alice','其他话题','{}');
  `);
    const search = new ThreadSearchService(
      db,
      new PluginAccessService(db),
      schema,
    );
    const keyword = '%_abc';
    const part = (text: string) => ({ type: 'text', text });
    const insert = (
      thread: string,
      role: string,
      content: unknown,
      date = '2020-01-01',
    ) =>
      db.query(
        `INSERT INTO mastra_messages (id,thread_id,role,type,content,"createdAt")
      VALUES ($1,$2,$3,'v2',$4,$5)`,
        [
          randomUUID(),
          thread,
          role,
          typeof content === 'string' ? content : JSON.stringify(content),
          date,
        ],
      );
    await insert('body', 'user', '旧记录 %_ABC');
    const excerpt = '甲'.repeat(32) + '%_AbC' + '乙'.repeat(64);
    await insert(
      'body',
      'assistant',
      { parts: [part('前文' + excerpt + '后文')] },
      '2021-01-01',
    );
    await insert('project', 'signal', {
      metadata: { signal: { type: 'user' } },
      parts: [part('项目 %_ABC')],
    });
    await insert('hidden', 'assistant', {
      parts: [
        { type: 'reasoning', text: keyword },
        { type: 'tool-invocation', result: keyword },
        { type: 'file', filename: keyword },
      ],
    });
    await insert('hidden', 'signal', {
      metadata: { signal: { type: 'state' } },
      parts: [part(keyword)],
    });
    await insert('hidden', 'assistant', {
      parts: [part('only wildcards Xabc')],
    });
    const result = await search.search('alice', { keyword, page: 0 });
    assert.deepEqual(result.threads.map((hit) => hit.id).sort(), [
      'body',
      'plugin',
      'project',
      'title',
    ]);
    assert.equal(
      result.threads.find((hit) => hit.id === 'body')?.snippet,
      '…' + excerpt + '…',
    );
    assert.equal(
      result.threads.find((hit) => hit.id === 'title')?.snippet,
      null,
    );
    assert.deepEqual(
      (
        await search.search('alice', { keyword, page: 0, projectId: 'visible' })
      ).threads.map((hit) => hit.id),
      ['project'],
    );
    assert.deepEqual(
      (await search.search('alice', { keyword, page: 0, projectId: 'removed' }))
        .threads,
      [],
    );
    assert.deepEqual(
      (await search.search('admin', { keyword, page: 0 })).threads.map(
        (hit) => hit.id,
      ),
      ['schedule'],
    );

    await insert('body', 'signal', {
      metadata: {
        signal: {
          type: 'notification',
          metadata: { channelWebhook: true },
          contents: [{ role: 'user', content: [part('旧版渠道通知')] }],
        },
      },
      parts: [part('占位文本')],
    });
    assert.equal(
      (await search.search('alice', { keyword: '渠道', page: 0 })).threads[0]
        ?.snippet,
      '旧版渠道通知',
    );
    assert.deepEqual(
      (await search.search('alice', { keyword: '占位', page: 0 })).threads,
      [],
    );
    assert.equal(
      (await search.search('alice', { keyword: '旧记录', page: 0 })).threads[0]
        ?.snippet,
      '旧记录 %_ABC',
    );

    await insert('body', 'assistant', { parts: [], content: '兼容历史正文' });
    assert.equal(
      (await search.search('alice', { keyword: '兼容历史', page: 0 }))
        .threads[0]?.snippet,
      '兼容历史正文',
    );

    await db.query(
      `INSERT INTO mastra_threads (id,"resourceId",title) SELECT 'page-' || n, 'user:alice', '分页' FROM generate_series(1,21) n`,
    );
    const first = await search.search('alice', { keyword: '分页', page: 0 });
    const second = await search.search('alice', { keyword: '分页', page: 1 });
    assert.equal(first.threads.length, 20);
    assert.equal(first.hasMore, true);
    assert.equal(second.threads.length, 1);
    assert.equal(second.hasMore, false);
    assert.equal(
      new Set([...first.threads, ...second.threads].map((hit) => hit.id)).size,
      21,
    );
    await db.undoLastMigration();
  },
);
