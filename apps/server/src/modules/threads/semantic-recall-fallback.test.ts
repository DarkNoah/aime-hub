import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { convertMessages } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import type { MastraVector } from '@mastra/core/vector';
import type { UIMessage } from 'ai';
import { ChatMemory, type ChatMemoryConfig } from '../../mastra/memory.js';
import type { LanguageModelService } from '../models/language-model.js';
import { createChatRunner } from './runner.js';
import { ThreadService } from './service.js';

function memoryConfig(
  embed: (values: string[]) => number[][],
): ChatMemoryConfig {
  return {
    embeddingReference: 'fixture/embedder',
    embedder: {
      specificationVersion: 'v3',
      provider: 'fixture',
      modelId: 'embedder',
      supportsParallelCalls: true,
      maxEmbeddingsPerCall: 16,
      doEmbed: async ({ values }) => ({
        embeddings: embed(values),
        warnings: [],
      }),
    },
    vector: {
      createIndex: async () => {},
      query: async () => [],
      upsert: async () => [],
    } as unknown as MastraVector,
    options: { semanticRecall: true },
  };
}

function stored(messages: UIMessage[], threadId: string) {
  return convertMessages(messages)
    .to('Mastra.V2')
    .map((row, i) => ({
      ...row,
      threadId,
      resourceId: 'user:alice',
      createdAt: new Date(1700000000000 + i),
    }));
}

test('continue uses saved tool output when the configured embedding model is offline', async (t) => {
  const storage = new InMemoryStore();
  const mastra = new Mastra({ storage, logger: false });
  const memory = new ChatMemory({ storage });
  const root = await mkdtemp('/tmp/continue-without-embedding-');
  let probes = 0;
  const config = memoryConfig(() => {
    probes++;
    throw new Error('Model not found (404)');
  });
  const prompts: string[] = [];
  const model = createMockModel({
    version: 'v2',
    mockText: 'Finished from history',
    spyStream: ({ prompt }) => prompts.push(JSON.stringify(prompt)),
  });
  const runner = createChatRunner(
    mastra,
    {
      getLanguageModel: async () => ({
        model,
        reference: 'fixture/chat',
        providerOptions: {},
        toolCall: false,
      }),
    } as unknown as LanguageModelService,
    root,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => config,
  );
  const service = new ThreadService(memory, runner);
  t.after(async () => {
    await service.shutdown();
    await mastra.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  const thread = await service.createThread('alice', {
    model: null,
    reasoningEffort: 'auto',
  });
  await memory.updateThread({
    id: thread.id,
    title: thread.title,
    metadata: { status: 'canceled' },
  });
  await memory.saveMessages({
    messages: stored(
      [
        {
          id: 'question',
          role: 'user',
          parts: [{ type: 'text', text: 'Summarize the report.' }],
        },
        {
          id: 'tool',
          role: 'assistant',
          parts: [
            {
              type: 'tool-read_file',
              toolCallId: 'read',
              state: 'output-available',
              input: { path: 'report' },
              output: 'Previously saved report',
            },
          ],
        },
      ],
      thread.id,
    ),
  });
  await service.continueRun('alice', thread.id);
  for (let i = 0; i < 300; i++) {
    const { thread: current } = await service.getThread('alice', thread.id);
    assert.ifError(current.error);
    if (current.status === 'success') break;
    await delay(10);
  }
  const result = await service.getThread('alice', thread.id);
  assert.equal(result.thread.status, 'success');
  assert.equal(probes, 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Previously saved report/);
  assert.equal(result.messages.filter((m) => m.role === 'user').length, 1);
  assert.match(JSON.stringify(result.messages), /Finished from history/);
});

test('an embedding failure after a successful probe preserves the committed rows without a second write', async (t) => {
  const storage = new InMemoryStore();
  let healthy = true;
  const config = memoryConfig((values) =>
    healthy ? values.map(() => [0, 1]) : [],
  );
  const memory = new ChatMemory({ ...config, storage });
  const processors = await memory.getInputProcessors();
  assert.ok(processors.some((p) => p.id === 'semantic-recall'));
  const thread = await memory.createThread({ resourceId: 'user:alice' });
  const store = (await storage.getStore('memory'))!;
  const writes = t.mock.method(store, 'saveMessages');
  const messages = stored(
    [
      {
        id: 'answer',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Persist this answer' }],
      },
    ],
    thread.id,
  );
  healthy = false;
  const saved = await memory.saveMessages({ messages });
  assert.equal(writes.mock.callCount(), 1);
  assert.deepEqual(
    saved.messages.map((m) => m.id),
    ['answer'],
  );
  const history = await memory.recall({
    threadId: thread.id,
    resourceId: 'user:alice',
    vectorSearchString: 'my answer',
  });
  assert.deepEqual(
    history.messages.map((m) => m.id),
    ['answer'],
  );
  assert.ok(
    !(await memory.getOutputProcessors()).some(
      (p) => p.id === 'semantic-recall',
    ),
  );
  const failure = new Error('storage unavailable');
  writes.mock.mockImplementation(async () => {
    throw failure;
  });
  await assert.rejects(memory.saveMessages({ messages }), failure);
  healthy = true;
  const reopened = new ChatMemory({ ...config, storage });
  assert.ok(
    (await reopened.getInputProcessors()).some(
      (p) => p.id === 'semantic-recall',
    ),
  );
});

test('an embedding outage during a semantic query falls back to the original thread and page', async () => {
  const storage = new InMemoryStore();
  const config = memoryConfig((values) => {
    if (values.includes('search the archive'))
      throw new Error('Embedding service offline');
    return values.map(() => [1, 0]);
  });
  const memory = new ChatMemory({ ...config, storage });
  const thread = await memory.createThread({ resourceId: 'user:alice' });
  const store = (await storage.getStore('memory'))!;
  await store.saveMessages({
    messages: stored(
      [
        {
          id: 'first',
          role: 'user',
          parts: [{ type: 'text', text: 'Earlier question' }],
        },
        {
          id: 'last',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Most recent answer' }],
        },
      ],
      thread.id,
    ),
  });
  const args = {
    threadId: thread.id,
    resourceId: 'user:alice',
    page: 0,
    perPage: 1,
  };
  const expected = await memory.recall(args);
  const actual = await memory.recall({
    ...args,
    vectorSearchString: 'search the archive',
  });
  assert.deepEqual(actual, expected);
  assert.ok(
    !(await memory.getInputProcessors()).some(
      (p) => p.id === 'semantic-recall',
    ),
  );
});
