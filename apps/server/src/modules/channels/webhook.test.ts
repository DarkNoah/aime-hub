import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { Memory } from '@mastra/memory';
import { createChatRunner } from '../threads/runner.js';
import { ThreadService } from '../threads/service.js';
import { readTurnPage, readTurnDetail } from '../threads/turn-history.js';
import type { LanguageModelService } from '../models/language-model.js';

const settings = { model: null, reasoningEffort: 'auto' } as const;
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 500; i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Native thread state did not settle');
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
async function createThreadFixture(
  t: TestContext,
  run: NonNullable<
    ConstructorParameters<typeof MastraLanguageModelV2Mock>[0]
  >['doStream'],
) {
  const root = await mkdtemp('/tmp/channel-webhook-');
  const storage = new InMemoryStore();
  const memory = new Memory({ storage, options: { generateTitle: false } });
  const mastra = new Mastra({
    storage,
    logger: false,
    backgroundTasks: { enabled: true },
  });
  const model = new MastraLanguageModelV2Mock({ doStream: run });
  const runner = createChatRunner(
    mastra,
    {
      getLanguageModel: async () => ({
        model,
        reference: 'mock/webhook',
        providerOptions: {},
        supportsImages: true,
        toolCall: false,
      }),
    } as unknown as LanguageModelService,
    root,
  );
  const service = new ThreadService(
    memory,
    runner,
    undefined,
    mastra.backgroundTaskManager,
  );
  t.after(async () => {
    await service.shutdown();
    await mastra.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  const thread = await service.createThread('alice', settings);
  return { service, thread, storage, memory };
}
function reply(text: string) {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: 'text-start', id: 'text' });
        controller.enqueue({ type: 'text-delta', id: 'text', delta: text });
        controller.enqueue({ type: 'text-end', id: 'text' });
        controller.enqueue({
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        });
        controller.close();
      },
    }),
  };
}

test('native webhook notifications wake the bound thread and reach an active conversation', async (t) => {
  const first = gate();
  t.after(first.release);
  const prompts: string[] = [];
  const { service, thread, storage, memory } = await createThreadFixture(
    t,
    async ({ prompt }) => {
      const call = prompts.push(JSON.stringify(prompt));
      if (call === 1) await first.promise;
      return reply('processed');
    },
  );
  const notify = (id: string) =>
    service.run(
      'alice',
      thread.id,
      {
        ...settings,
        id,
        isImmediate: true,
        createdBy: 'alice',
        parts: [
          { type: 'text', text: 'Handle this event privately.' },
          { type: 'text', text: id },
        ],
      },
      { connectionId: 'channel-a', kind: 'build', payload: { id } },
    );
  await notify('webhook01');
  await until(() => prompts.length === 1);
  assert.match(prompts[0], /Handle this event privately/);
  assert.match(prompts[0], /webhook01/);
  await notify('webhook02');
  first.release();
  await until(
    async () =>
      prompts.some((p) => p.includes('webhook02')) &&
      (await service.getThread('alice', thread.id)).thread.status === 'success',
  );
  const inbox = await storage.getStore('notifications');
  const records = await inbox!.listNotifications({
    threadId: thread.id,
    source: 'webhook',
  });
  assert.equal(records.length, 2);
  assert.ok(
    records.every(
      (record) => record.status === 'delivered' && record.kind === 'build',
    ),
  );
  assert.deepEqual(
    new Set(records.map((record) => JSON.stringify(record.payload))),
    new Set(['{"id":"webhook01"}', '{"id":"webhook02"}']),
  );
  const scope = { threadId: thread.id, resourceId: 'user:alice' };
  const history = await readTurnPage(memory, scope);
  const firstTurn = await readTurnDetail(
    memory,
    scope,
    'webhook01',
    history.locators.get('webhook01')!,
  );
  assert.deepEqual(
    firstTurn.filter((m) => m.role === 'user').map((m) => m.id),
    ['webhook01'],
  );
  const snapshot = await service.getThread('alice', thread.id);
  assert.deepEqual(
    snapshot.messages.filter((m) => m.role === 'user').map((m) => m.id),
    ['webhook01', 'webhook02'],
  );
});

test('a plugin submits one normal user turn to the original accessible thread', async (t) => {
  const prompts: string[] = [];
  const { service, thread } = await createThreadFixture(
    t,
    async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      return reply('checked');
    },
  );
  const message = '策略请求复核实时行情';
  await assert.rejects(
    service.runPluginMessage('bob', thread.id, 'paper-event-1', message),
  );
  await service.runPluginMessage('alice', thread.id, 'paper-event-1', message);
  await service.runPluginMessage('alice', thread.id, 'paper-event-1', message);
  await until(
    async () =>
      (await service.getThread('alice', thread.id)).thread.status === 'success',
  );
  const { messages } = await service.getThread('alice', thread.id);
  assert.deepEqual(
    messages.filter((m) => m.role === 'user').map((m) => m.id),
    ['paper-event-1'],
  );
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(message));
});
