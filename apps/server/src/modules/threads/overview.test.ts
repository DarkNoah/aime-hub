import assert from 'node:assert/strict';
import test from 'node:test';
import { Memory } from '@mastra/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { convertMessages } from '@mastra/core/agent';
import { isToolUIPart, type UIMessage } from 'ai';
import { isChatToolSummaryPart } from '@aime/shared/chat-turns';
import { ThreadService } from './service.js';
import { createApp } from '../../app.js';

async function fixture() {
  const storage = new InMemoryStore();
  const memory = new Memory({ storage, options: { generateTitle: false, semanticRecall: false } });
  const service = new ThreadService(memory, {
    async validate() {},
    async createWorkspace() { return '/tmp/thread-overview'; },
    async open() { throw new Error('Reading an overview must not start an agent'); },
  });
  const thread = await service.createThread('alice', { model: null, reasoningEffort: 'auto' });
  const store = (await storage.getStore('memory'))!;
  async function save(messages: UIMessage[]) {
    await store.saveMessages({ messages: messages.flatMap((message, index) =>
      convertMessages([message]).to('Mastra.V2').map((raw) => ({
        ...raw, threadId: thread.id, resourceId: 'user:alice',
        createdAt: new Date(1_700_000_000_000 + index),
        content: JSON.parse(JSON.stringify(raw.content)),
      })),
    ) });
  }
  let userId: string | undefined = 'alice';
  const auth = { api: { getSession: async () => userId ? { user: { id: userId, role: 'user' } } : null } } as unknown as Parameters<typeof createApp>[0];
  const app = createApp(auth, undefined, { threads: service, models: {} as never, webOrigin: 'http://localhost:5173' });
  return { service, thread, save, app, setUser: (id?: string) => { userId = id; } };
}

const user = (id: string): UIMessage => ({ id, role: 'user', parts: [{ type: 'text', text: `Question ${id}` }] });
const tool = (id: string, output: unknown = { text: id }): UIMessage['parts'][number] => ({
  type: 'tool-read_file', toolCallId: id, state: 'output-available', input: { path: `${id}.txt` }, output,
});

test('public overview omits a 70 MiB tool result, keeps all text and matches summary SSE', async (t) => {
  const f = await fixture();
  t.after(() => f.service.shutdown());
  await f.save([user('u1'), { id: 'assistant', role: 'assistant', parts: [
    { type: 'text', text: 'Before tools' },
    tool('large', { text: 'x'.repeat(70 * 1024 * 1024) }),
    tool('small'),
    { type: 'text', text: 'Between tools' },
    tool('last'),
    { type: 'text', text: 'Final answer' },
  ] }]);
  const response = await f.app.request(`/api/threads/${f.thread.id}`);
  assert.equal(response.status, 200);
  const json = await response.text();
  assert.ok(Buffer.byteLength(json) < 10_000, `Overview unexpectedly contains ${Buffer.byteLength(json)} bytes`);
  const snapshot = JSON.parse(json) as Awaited<ReturnType<ThreadService['getThreadOverview']>>;
  assert.equal('messages' in snapshot, false);
  assert.deepEqual(snapshot.turns[0].assistant!.parts.filter((p) => p.type === 'text').map((p) => p.text), ['Before tools', 'Between tools', 'Final answer']);
  const calls = snapshot.turns[0].assistant!.parts.filter(isChatToolSummaryPart);
  assert.deepEqual(calls.map((p) => p.data.toolCallId), ['large', 'small', 'last']);
  const unsubscribe = await f.service.subscribe('alice', f.thread.id, () => {}, undefined, undefined, (stream) => {
    assert.deepEqual(stream.turns, snapshot.turns);
  });
  unsubscribe();
  // Adjacent calls in one assistant message must never load each other's results.
  const detail = await f.service.toolDetail('alice', f.thread.id, 'u1', 'small');
  assert.equal(detail.toolCallId, 'small');
  assert.deepEqual(detail.input, { path: 'small.txt' });
  assert.deepEqual(detail.output, { text: 'small' });
  assert.ok(JSON.stringify(detail).length < 2_000);
  t.diagnostic(`70 MiB tool payload -> ${Buffer.byteLength(json)} byte overview`);
});

test('single-call details retain authorization and legacy pages omit payloads', async (t) => {
  const f = await fixture();
  t.after(() => f.service.shutdown());
  await f.save([user('u1'), { id: 'a1', role: 'assistant', parts: Array.from({ length: 45 }, (_, i) => tool(`call-${i}`, {text: 'private-' + i})) }]);
  const overview = await f.service.getThreadOverview('alice', f.thread.id);
  const calls = overview.turns[0].assistant!.parts.filter(isChatToolSummaryPart);
  assert.equal(calls.length, 45);
  assert.doesNotMatch(JSON.stringify(calls), /private-|"input"|"output"/);
  const path = `/api/threads/${f.thread.id}/turns/u1`;
  for (const url of [path, `/api/threads/${f.thread.id}/history?view=full`]) {
    const page = await f.app.request(url);
    assert.equal(page.status, 200);
    assert.doesNotMatch(await page.text(), /private-/);
  }
  const url = path + '/tools/call-23';
  const response = await f.app.request(url);
  assert.equal(response.status, 200);
  const detail = await response.json();
  assert.equal(detail.toolCallId, 'call-23');
  assert.deepEqual(detail.output, {text:'private-23'});
  assert.equal((await f.app.request(path + '/tools/missing')).status, 404);
  f.setUser('bob');
  assert.equal((await f.app.request(url)).status, 404);
  f.setUser();
  assert.equal((await f.app.request(url)).status, 401);
});

test('overview pages preserve every user and intermediate text across more than 20 turns', async (t) => {
  const f = await fixture();
  t.after(() => f.service.shutdown());
  await f.save(Array.from({ length: 25 }, (_, i) => [user(`u${i}`), { id: `a${i}`, role: 'assistant', parts: [{ type: 'text', text: `start ${i}` }, tool(`call-${i}`), { type: 'text', text: `end ${i}` }] } as UIMessage]).flat());
  const latest = await f.service.getThreadOverview('alice', f.thread.id);
  assert.equal(latest.turns.length, 20);
  assert.ok(latest.history?.cursor);
  const earlier = await f.service.turnHistory('alice', f.thread.id, latest.history.cursor);
  const all = [...earlier.turns, ...latest.turns];
  assert.equal(all.length, 25);
  assert.deepEqual(all.map((turn) => turn.user!.id), Array.from({ length: 25 }, (_, i) => `u${i}`));
  assert.equal(all.flatMap((turn) => turn.assistant!.parts.filter((p) => p.type === 'text')).length, 50);
  assert.equal(earlier.hasMore, false);
  const detail = await f.service.toolDetail('alice', f.thread.id, all[0].id, 'call-0', all[0].cursor);
  assert.deepEqual(detail.output, { text: 'call-0' });
  await assert.rejects(f.service.toolDetail('alice', f.thread.id, all[0].id, 'call-1', all[0].cursor), /TOOL_CALL_NOT_FOUND/);
});

test('legacy user and generated media use authorized URLs, including range requests', async (t) => {
  const f = await fixture();
  t.after(() => f.service.shutdown());
  const bytes = Buffer.from('legacy-image-bytes');
  await f.save([
    { ...user('u1'), parts: [...user('u1').parts, { type: 'file', mediaType: 'image/png', url: `data:image/png;base64,${bytes.toString('base64')}` }] },
    { id: 'a1', role: 'assistant', parts: [{ type: 'tool-image_gen', toolCallId: 'generated', state: 'output-available', input: { ref_images: [`data:image/png;base64,${bytes.toString('base64')}`] }, output: { content: [{ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') }] } }] },
  ]);
  const overview = await f.service.getThreadOverview('alice', f.thread.id);
  assert.equal(JSON.stringify(overview).includes(bytes.toString('base64')), false);
  const file = overview.turns[0].user!.parts.find((p) => p.type === 'file')!;
  const response = await f.app.request(file.url);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.match(response.headers.get('content-security-policy')!, /sandbox/);
  const ranged = await f.app.request(file.url, { headers: { Range: 'bytes=2-5' } });
  assert.equal(ranged.status, 206);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), bytes.subarray(2, 6));
  assert.equal((await f.app.request(file.url, { headers: { Range: 'bytes=999-' } })).status, 416);
  const generated = overview.turns[0].assistant!.parts.find(isToolUIPart)!;
  const output = generated.output as { content: { url: string }[] };
  assert.deepEqual(Buffer.from(await (await f.app.request(output.content[0].url)).arrayBuffer()), bytes);
  f.setUser('bob');
  assert.equal((await f.app.request(file.url)).status, 404);
  f.setUser();
  assert.equal((await f.app.request(file.url)).status, 401);
});
