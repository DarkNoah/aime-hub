import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createSignal, type MastraDBMessage } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { Pool } from 'pg';
import { createChatStorage } from '../../mastra/storage.js';
import type { ChatSessionEvent } from './session.js';
import { SessionHistory, SESSION_HISTORY_SIZE } from './session-history.js';

const scope = { threadId: 'history', resourceId: 'user:alice' };
const at = new Date('2026-12-30T07:00:00Z');
type Update = Extract<ChatSessionEvent, { type: 'reconcile' }>;

function reply(id: string, text = id): MastraDBMessage {
  return {
    ...scope,
    id,
    role: 'assistant',
    createdAt: at,
    content: { format: 2, parts: [{ type: 'text', text }] },
  };
}

function observe(
  storage: InMemoryStore | ReturnType<typeof createChatStorage>['storage'],
  memory: Memory,
) {
  const events: Update[] = [];
  const history = new SessionHistory(
    storage,
    memory,
    scope,
    (m) => m,
    (event) => {
      if (event.type === 'reconcile') events.push(event);
    },
  );
  return { history, events };
}

test('history reuses unchanged rows, preserves unsaved drafts and replaces only a late tool result', async () => {
  const storage = new InMemoryStore();
  const memory = new Memory({ storage });
  await memory.createThread(scope);
  const store = (await storage.getStore('memory'))!;
  const result = (value: string): MastraDBMessage => ({
    ...reply('tool'),
    content: {
      format: 2,
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: {
            toolCallId: 'call',
            toolName: 'exec',
            state: 'result',
            args: {},
            result: value,
          },
        },
      ],
    },
  });
  const user = createSignal({
    type: 'user',
    id: 'signal',
    contents: 'hello',
    createdAt: at,
    metadata: { clientMessageId: 'client' },
  }).toDBMessage(scope);
  await store.saveMessages({
    messages: [user, reply('big', 'x'.repeat(1024 * 1024)), result('pending')],
  });
  const { history, events } = observe(storage, memory);
  await history.prepare();
  history.initialize(
    (await memory.recall({ ...scope, hideSignals: false })).messages,
  );
  const big = history.messages.get('big');
  assert.ok(big);
  assert.deepEqual(events[0].persistedInputIds, ['client']);
  history.messages.set('draft', {
    id: 'draft',
    role: 'assistant',
    parts: [{ type: 'text', text: 'unsaved' }],
  });
  await history.refresh(['draft']);
  assert.equal(history.messages.get('big'), big);
  assert.ok(history.messages.has('draft'));
  assert.deepEqual(events.at(-1)?.messages, []);
  await store.saveMessages({ messages: [result('success')] });
  await history.refresh();
  assert.deepEqual(
    events.at(-1)?.messages.map((m) => m.id),
    ['tool'],
  );
  assert.equal(history.messages.get('big'), big);
  await store.deleteMessages(['signal']);
  await history.refresh();
  assert.deepEqual(events.at(-1)?.removedMessageIds, ['client']);
  assert.ok(history.messages.has('draft'));
});

test(
  'PostgreSQL reloads only changed bodies, serializes overlapping refreshes and distinguishes eviction from deletion',
  {
    skip: !process.env.TEST_DATABASE_URL,
  },
  async (t) => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const schema = 'sync_test_' + randomUUID().replaceAll('-', '');
    const { storage, memory } = createChatStorage(pool, schema);
    t.after(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    });
    await storage.init();
    await memory.createThread(scope);
    const store = (await storage.getStore('memory'))!;
    const initial = Array.from({ length: SESSION_HISTORY_SIZE }, (_, n) =>
      reply(String(n).padStart(3, '0')),
    );
    await store.saveMessages({ messages: initial });
    const { history, events } = observe(storage, memory);
    await history.prepare();
    history.initialize(
      (
        await memory.recall({
          ...scope,
          perPage: SESSION_HISTORY_SIZE,
          hideSignals: false,
        })
      ).messages,
    );
    const read = t.mock.method(store, 'listMessagesById');
    const full = t.mock.method(memory, 'recall');
    const kept = history.messages.get('050');
    assert.ok(kept);
    await history.refresh();
    assert.equal(read.mock.callCount(), 0);
    assert.deepEqual(events.at(-1)?.messages, []);
    // Same ID, creation time and byte length. The update must still be noticed.
    await store.saveMessages({ messages: [reply('007', 'new'), reply('080')] });
    await Promise.all([history.refresh(), history.refresh()]);
    assert.equal(read.mock.callCount(), 1);
    assert.deepEqual(read.mock.calls[0].arguments[0].messageIds.sort(), [
      '007',
      '080',
    ]);
    assert.deepEqual(
      events
        .flatMap((e) => e.messages.map((m) => m.id))
        .slice(SESSION_HISTORY_SIZE),
      ['007', '080'],
    );
    assert.equal(history.messages.get('050'), kept);
    assert.ok(history.messages.has('000'));
    assert.deepEqual(
      events.flatMap((e) => e.removedMessageIds),
      [],
    );
    await store.deleteMessages(['007']);
    await history.refresh();
    assert.deepEqual(events.at(-1)?.removedMessageIds, ['007']);
    assert.ok(!history.messages.has('007'));
    assert.equal(full.mock.callCount(), 0);
    assert.equal(history.messages.get('050'), kept);
  },
);
