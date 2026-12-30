import assert from 'node:assert/strict';
import test from 'node:test';
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { fakeMemory } from '../../../../../scripts/fixtures/thread-memory.js';
import { sessionStub } from '../../../../../scripts/fixtures/thread-session.js';
import { ThreadService } from './service.js';
import type { ChatSessionEvent } from './session.js';
import { consumeSnapshots } from './stream-snapshots.js';

function stream(chunks: UIMessageChunk[]) {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

test('text and reasoning reuse prior images and tool outputs without cloning any full message', async (t) => {
  const data = 'x'.repeat(1024 * 1024);
  const seed: UIMessage = {
    id: 'reply',
    role: 'assistant',
    parts: [
      {
        type: 'file',
        mediaType: 'image/jpeg',
        url: 'data:image/jpeg;base64,' + data,
      },
      {
        type: 'tool-read',
        toolCallId: 'read',
        input: {},
        state: 'input-available',
      },
    ],
  };
  const output = { content: [{ type: 'image', data }] };
  const chunks: UIMessageChunk[] = [
    { type: 'tool-output-available', toolCallId: 'read', output },
    { type: 'reasoning-start', id: 'r' },
    { type: 'reasoning-delta', id: 'r', delta: 'thinking' },
    { type: 'reasoning-end', id: 'r' },
    { type: 'text-start', id: 't' },
    ...Array.from({ length: 100 }, () => ({
      type: 'text-delta' as const,
      id: 't',
      delta: '字',
    })),
    { type: 'text-end', id: 't' },
  ];
  const snapshots: UIMessage[] = [];
  const errors: unknown[] = [];
  const clone = t.mock.method(globalThis, 'structuredClone');
  await consumeSnapshots(
    stream(chunks),
    seed,
    (m) => snapshots.push(m),
    (e) => errors.push(e),
  );
  assert.deepEqual(errors, []);
  assert.equal(snapshots.length, chunks.length);
  for (const call of clone.mock.calls) {
    const [value] = call.arguments;
    if (value && typeof value === 'object') assert.ok(!('parts' in value));
  }
  assert.equal(seed.parts.length, 2);
  assert.equal(
    seed.parts[1].type === 'tool-read' && seed.parts[1].state,
    'input-available',
  );
  const tool = snapshots[0].parts[1];
  assert.ok(tool.type === 'tool-read' && tool.state === 'output-available');
  output.content[0].data = 'later mutation';
  assert.deepEqual(tool.output, { content: [{ type: 'image', data }] });
  for (const message of snapshots) {
    assert.equal(message.parts[0], seed.parts[0]);
    assert.equal(message.parts[1], tool);
  }
  for (let n = 0; n <= 100; n++) {
    const text = snapshots[4 + n].parts.at(-1);
    assert.ok(text?.type === 'text' && text.state === 'streaming');
    assert.equal(text.text, '字'.repeat(n));
  }
  const end = snapshots.at(-1)?.parts.at(-1);
  assert.ok(end?.type === 'text' && end.state === 'done');
});

test('all snapshots match the SDK through interleaved text, tool revisions, metadata and recoverable errors', async () => {
  const chunks: UIMessageChunk[] = [
    {
      type: 'start',
      messageId: 'reply',
      messageMetadata: { nested: { first: true } },
    },
    { type: 'start-step' },
    {
      type: 'tool-input-start',
      toolName: 'read',
      toolCallId: 'a',
      dynamic: true,
    },
    { type: 'tool-input-delta', toolCallId: 'a', inputTextDelta: '{"id":1' },
    {
      type: 'tool-input-available',
      toolName: 'read',
      toolCallId: 'a',
      dynamic: true,
      input: { id: 1 },
    },
    {
      type: 'tool-output-available',
      toolCallId: 'a',
      preliminary: true,
      output: { progress: 50 },
    },
    { type: 'data-progress', id: 'p', data: { progress: 50 } },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'a' },
    { type: 'error', errorText: 'non-fatal' },
    {
      type: 'tool-output-available',
      toolCallId: 'a',
      output: { progress: 100 },
    },
    { type: 'data-progress', id: 'p', data: { progress: 100 } },
    { type: 'message-metadata', messageMetadata: { nested: { second: true } } },
    {
      type: 'text-delta',
      id: 't',
      delta: 'b',
      providerMetadata: { model: { itemId: 'i' } },
    },
    { type: 'text-end', id: 't' },
    { type: 'finish-step' },
    { type: 'finish', messageMetadata: { done: true } },
  ];
  const expected: UIMessage[] = [];
  const expectedErrors: unknown[] = [];
  for await (const message of readUIMessageStream({
    stream: stream(structuredClone(chunks)),
    onError: (error) => expectedErrors.push(error),
  }))
    expected.push(message);
  const actual: UIMessage[] = [];
  const errors: unknown[] = [];
  await consumeSnapshots(
    stream(chunks),
    undefined,
    (m) => actual.push(m),
    (e) => errors.push(e),
  );
  assert.deepEqual(errors, expectedErrors);
  assert.deepEqual(actual, expected);
});

test(
  'the live runtime and subscription keep the original tool part across text updates',
  { timeout: 5000 },
  async (t) => {
    let emit!: (event: ChatSessionEvent) => void;
    const service = new ThreadService(fakeMemory().memory, {
      async validate() {},
      async createWorkspace() {
        return 'workspace';
      },
      async open({ onEvent }) {
        emit = onEvent;
        return sessionStub();
      },
    });
    t.after(() => service.shutdown());
    const settings = { model: null, reasoningEffort: 'auto' } as const;
    const thread = await service.createThread('alice', settings);
    let complete!: (message: UIMessage) => void;
    const received = new Promise<UIMessage>((resolve) => {
      complete = resolve;
    });
    await service.subscribe('alice', thread.id, ({ messages }) => {
      const update = messages.find((m) => m.id === 'reply');
      const part = update?.parts.at(-1);
      if (update && part?.type === 'text' && part.state === 'done')
        complete(update);
    });
    await service.run('alice', thread.id, {
      ...settings,
      id: 'user-message',
      isImmediate: false,
      parts: [{ type: 'text', text: 'Begin' }],
    });
    emit({ type: 'status', status: 'running', runId: 'run' });
    const tool = {
      type: 'tool-read',
      toolCallId: 'call',
      input: {},
      state: 'output-available',
      output: { data: 'image' },
    } as const;
    const errors: unknown[] = [];
    await consumeSnapshots(
      stream([
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'hello' },
        { type: 'text-end', id: 't' },
      ]),
      { id: 'reply', role: 'assistant', parts: [tool] },
      (message) => emit({ type: 'message', active: true, message }),
      (e) => errors.push(e),
    );
    assert.deepEqual(errors, []);
    assert.equal((await received).parts[0], tool);
    const { messages } = await service.getThread('alice', thread.id);
    assert.equal(messages.find((m) => m.id === 'reply')?.parts[0], tool);
    emit({ type: 'status', status: 'success', runId: 'run' });
  },
);
