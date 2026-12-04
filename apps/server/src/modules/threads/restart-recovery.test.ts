import { createChatStorage } from '../../mastra/storage.js';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { threadOwnership } from './restart-recovery.js';
import { sessionStub } from '../../../../../scripts/fixtures/thread-session.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { Memory } from '@mastra/memory';
import type { LanguageModelService } from '../models/language-model.js';
import { createChatRunner } from './runner.js';
import { ThreadService } from './service.js';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

test(
  'restart restores an interrupted turn and a background executor with its original task id',
  { timeout: 30000 },
  async (t) => {
    const root = await mkdtemp('/tmp/thread-restart-');
    const pool =
      process.env.THREAD_DATABASE_INTEGRATION === '1'
        ? new Pool({ connectionString: process.env.DATABASE_URL })
        : undefined;
    const schemaName = 'restart_test_' + randomUUID().replaceAll('-', '');
    const storage = pool
      ? createChatStorage(pool, schemaName).storage
      : new InMemoryStore();
    await storage.init();
    const client = await pool?.connect();
    const ownership = client
      ? threadOwnership(client)
      : { acquire: async () => true, release: async () => {} };

    const memory = new Memory({ storage, options: { generateTitle: false } });
    const settings = { model: 'mock/text', reasoningEffort: 'auto' } as const;
    const prompts: string[] = [];
    let taskCalls = 0;
    const tool = createTool({
      id: 'probe',
      description: 'Verify the restored background task.',
      inputSchema: z.object({ name: z.string() }),
      background: { enabled: true, maxRetries: pool ? 0 : 1 },
      execute: async ({ name }, ctx) => {
        assert.equal(ctx.requestContext?.get('userId'), 'alice');
        assert.equal(ctx.agent?.isBackgroundTask, true);
        ++taskCalls;
        if (taskCalls === 1) {
          try {
            await delay(20000, undefined, { signal: ctx.abortSignal });
          } catch (error) {
            // Some application tools report cancellation as a normal return.
            if (pool && ctx.abortSignal?.aborted) return '用户中止了操作';
            throw error;
          }
        }
        return 'verified result for ' + name;
      },
    });
    let first = true;
    const boot = () => {
      const mastra = new Mastra({
        storage,
        logger: false,
        backgroundTasks: { enabled: true, recoverStaleTasksOnStart: false },
      });
      const model = new MastraLanguageModelV2Mock({
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          const launch = first;
          first = false;
          return {
            stream: new ReadableStream({
              start(controller) {
                if (launch)
                  controller.enqueue({
                    type: 'tool-call',
                    toolCallId: 'probe-call',
                    toolName: 'probe',
                    input: '{"name":"restart"}',
                  });
                else {
                  controller.enqueue({ type: 'text-start', id: 'reply' });
                  controller.enqueue({
                    type: 'text-delta',
                    id: 'reply',
                    delta: 'finished',
                  });
                  controller.enqueue({ type: 'text-end', id: 'reply' });
                }
                controller.enqueue({
                  type: 'finish',
                  finishReason: launch ? 'tool-calls' : 'stop',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                });
                controller.close();
              },
            }),
          };
        },
      });
      const runner = createChatRunner(
        mastra,
        {
          getLanguageModel: async () => ({
            model,
            reference: 'mock/text',
            providerOptions: {},
            toolCall: false,
          }),
        } as unknown as LanguageModelService,
        root,
        undefined,
        { buildTools: async () => ({ probe: tool }) },
      );
      const manager = mastra.backgroundTaskManager!;
      const service = new ThreadService(
        memory,
        runner,
        undefined,
        manager,
        undefined,
        {
          manager,
          ownership,
          userEnabled: async (id) => id === 'alice',
        },
      );
      return { mastra, manager, service };
    };
    let server = boot();
    t.after(async () => {
      await server.service.shutdown();
      await server.mastra.shutdown();
      await rm(root, { recursive: true, force: true });
      client?.release(true);
      if (pool) {
        await pool.query('DROP SCHEMA "' + schemaName + '" CASCADE');
        await pool.end();
      }
    });
    const thread = await server.service.createThread('alice', settings);
    await server.service.updateThread('alice', thread.id, {
      title: 'recover me',
    });
    await server.service.run('alice', thread.id, {
      ...settings,
      id: 'original-message',
      isImmediate: false,
      parts: [{ type: 'text', text: 'Use probe for restart' }],
    });
    for (let n = 0; n < 300 && !taskCalls; n++) await delay(10);
    assert.equal(taskCalls, 1);
    const [task] = (await server.manager.listTasks({ threadId: thread.id }))
      .tasks;
    assert.equal(task.status, 'running');
    await server.service.shutdown();
    await server.mastra.shutdown();
    assert.equal((await server.manager.getTask(task.id))?.status, 'running');
    server = boot();
    await server.service.startRecovery();
    for (
      let n = 0;
      n < 400 &&
      !prompts.some((p) => p.includes('verified result for restart'));
      n++
    )
      await delay(30);
    const after = await server.manager.getTask(task.id);
    assert.equal(after?.status, 'completed', JSON.stringify(after));
    assert.equal(taskCalls, 2);
    assert.ok(
      prompts.some((p) => p.includes('verified result for restart')),
      JSON.stringify(prompts.map((p) => p.slice(-700))),
    );
    const snapshot = await server.service.getThread('alice', thread.id);
    assert.equal(snapshot.messages.filter((m) => m.role === 'user').length, 1);
    assert.equal(
      (await server.manager.listTasks({ threadId: thread.id })).total,
      1,
    );
  },
);

test('startup continues only active turns, preserves human input, and skips other owners', async (t) => {
  const memory = new Memory({
    storage: new InMemoryStore(),
    options: { generateTitle: false },
  });
  const opened: string[] = [];
  const delivered: string[] = [];
  const checked: string[] = [];
  const settings = { model: null, reasoningEffort: 'auto' } as const;
  const service = new ThreadService(
    memory,
    {
      async open({ thread }) {
        opened.push(thread.id);
        return sessionStub({
          async retry() {
            delivered.push('history ' + thread.id);
          },
          async send(input) {
            delivered.push(input.id);
          },
        });
      },
      async createWorkspace() {
        return '/tmp';
      },
      async validate() {},
    },
    undefined,
    undefined,
    undefined,
    {
      ownership: {
        acquire: async (id) => id !== 'owned',
        release: async () => {},
      },
      userEnabled: async (id) => {
        checked.push(id);
        return id === 'alice';
      },
    },
  );
  t.after(() => service.shutdown());
  for (const [id, status] of Object.entries({
    unfinished: 'running',
    pending: 'pending',
    owned: 'running',
    canceled: 'canceled',
    waiting: 'waiting',
    approval: 'running',
    revoked: 'running',
    complete: 'success',
  })) {
    const actor = id === 'revoked' ? 'bob' : 'alice';
    const thread = await memory.createThread({
      threadId: id,
      resourceId: 'user:' + actor,
      title: id,
      metadata: {
        ...settings,
        status,
        activeId: status === 'running' ? 'old-run' : null,
        ...(id === 'approval' && {
          toolInteractions: [
            {
              id: 'interaction',
              runId: 'old-run',
              kind: 'approval',
              toolName: 'probe',
              toolCallId: 'call-id',
              settings,
            },
          ],
        }),
        ...(id === 'pending' && {
          restartInput: {
            userId: actor,
            input: {
              ...settings,
              id: 'not-saved-yet',
              isImmediate: false,
              parts: [{ type: 'text', text: 'original request' }],
            },
          },
        }),
      },
    });
    if (id !== 'pending')
      await memory.saveMessages({
        messages: [
          {
            id: 'user-' + id,
            threadId: id,
            resourceId: thread.resourceId,
            role: 'user',
            createdAt: new Date(),
            content: { format: 2, parts: [{ type: 'text', text: id }] },
          },
        ],
      });
  }
  await service.startRecovery();
  assert.deepEqual(opened.sort(), ['pending', 'unfinished']);
  assert.deepEqual(
    (await memory.getThreadById({ threadId: 'pending' }))?.metadata
      ?.acceptedIds,
    ['not-saved-yet'],
  );
  assert.deepEqual(delivered.sort(), ['history unfinished', 'not-saved-yet']);
  assert.equal(
    (await memory.getThreadById({ threadId: 'approval' }))?.metadata?.status,
    'suspended',
  );
  assert.equal(
    (await memory.getThreadById({ threadId: 'owned' }))?.metadata?.activeId,
    'old-run',
  );
  assert.equal(
    (await memory.getThreadById({ threadId: 'revoked' }))?.metadata?.status,
    'failed',
  );
  assert.ok(checked.includes('bob'));
});

test(
  'Postgres releases the execution lock when a server connection dies',
  {
    skip: process.env.THREAD_DATABASE_INTEGRATION !== '1',
  },
  async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const first = await pool.connect();
    const second = await pool.connect();
    const id = randomUUID();
    const owner = threadOwnership(first);
    const successor = threadOwnership(second);
    let disconnected = false;
    try {
      assert.equal(await owner.acquire(id), true);
      assert.equal(await successor.acquire(id), false);
      first.release(true);
      disconnected = true;
      let acquired = false;
      for (let i = 0; i < 50 && !acquired; i++) {
        acquired = await successor.acquire(id);
        if (!acquired) await delay(10);
      }
      assert.equal(acquired, true);
      await successor.release(id);
    } finally {
      if (!disconnected) first.release(true);
      second.release(true);
      await pool.end();
    }
  },
);
