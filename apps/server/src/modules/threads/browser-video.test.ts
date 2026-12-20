import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import {
  BrowserInputQueue,
  emptyBrowserState,
  type BrowserAction,
} from '@aime/shared/browser';
import { BrowserVideoFeed } from './browser/video-feed.js';

test('a slow transport collapses adjacent pointer, wheel and text updates without losing release order', async () => {
  const calls: BrowserAction[] = [];
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queue = new BrowserInputQueue(async (action) => {
    calls.push(action);
    await wait;
  });
  const mouse = (
    type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel',
    x: number,
    deltaY?: number,
  ): BrowserAction => ({ kind: 'mouse', event: { type, x, y: 3, deltaY } });
  const first = queue.push(mouse('mouseMoved', 0));
  await nextTick();
  const rest = [
    ...Array.from({ length: 120 }, (_, i) =>
      queue.push(mouse('mouseMoved', i)),
    ),
    queue.push(mouse('mousePressed', 120)),
    queue.push(mouse('mouseMoved', 121)),
    queue.push(mouse('mouseMoved', 150)),
    queue.push(mouse('mouseReleased', 155)),
    queue.push(mouse('mouseWheel', 155, 2)),
    queue.push(mouse('mouseWheel', 155, 3)),
    queue.push({ kind: 'text', text: '你' }),
    queue.push({ kind: 'text', text: '好' }),
  ];
  assert.equal(calls.length, 1);
  release();
  await Promise.all([first, ...rest]);
  assert.deepEqual(calls, [
    mouse('mouseMoved', 0),
    mouse('mouseMoved', 119),
    mouse('mousePressed', 120),
    mouse('mouseMoved', 150),
    mouse('mouseReleased', 155),
    {
      kind: 'mouse',
      event: { type: 'mouseWheel', x: 155, y: 3, deltaY: 5, deltaX: 0 },
    },
    { kind: 'text', text: '你好' },
  ]);
});

test('reset interrupts the pending chain and prevents stale input on a new page', async () => {
  const calls: BrowserAction[] = [];
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queue = new BrowserInputQueue(async (action) => {
    calls.push(action);
    if (action.kind === 'reload') await wait;
  });
  const first = queue.push({ kind: 'reload' });
  await nextTick();
  const stale = queue.push({ kind: 'text', text: 'stale' });
  queue.reset();
  await queue.push({ kind: 'text', text: 'fresh' });
  release();
  await Promise.all([first, stale]);
  assert.deepEqual(calls, [
    { kind: 'reload' },
    { kind: 'text', text: 'fresh' },
  ]);
});

test('a viewer keeps JPEG until decoded playback, restores the latest image on failure and rejects control commands', async () => {
  const events: string[] = [],
    frames: string[] = [],
    calls: BrowserAction[] = [];
  let notify!: (message: string) => void;
  let closed = 0;
  const feed = new BrowserVideoFeed(
    'thread',
    'session',
    'user',
    (type, data) =>
      events.push(type === 'frame' ? (data as { data: string }).data : type),
    async (action) => {
      calls.push(action);
    },
    (_sdp, callback) => {
      notify = callback;
      return {
        start: async () => 'answer',
        close() {
          closed++;
        },
        frame(frame) {
          frames.push(frame.data);
        },
      };
    },
  );
  const frame = (data: string) =>
    feed.receive({
      type: 'frame',
      frame: { data, viewport: { width: 1280, height: 720 } },
    });
  feed.receive({
    type: 'state',
    state: { ...emptyBrowserState, status: 'ready' },
  });
  frame('initial');
  await feed.start('a', 'offer');
  notify('open');
  frame('before');
  assert.deepEqual(events, ['state', 'initial', 'before']);
  notify('input:playing');
  frame('after');
  feed.stop('stale');
  assert.deepEqual(events, ['state', 'initial', 'before']);
  assert.deepEqual(frames, ['initial', 'before', 'after']);
  notify('input:{"kind":"text","text":"safe"}');
  await nextTick();
  notify('input:{"kind":"close"}');
  notify('input:{"kind":"text","text":"stale"}');
  await nextTick();
  assert.deepEqual(calls, [{ kind: 'text', text: 'safe' }]);
  assert.equal(closed, 1);
  assert.equal(feed.videoActive(), false);
  assert.deepEqual(events.slice(-2), ['webrtc-end', 'after']);
  await feed.start('b', 'new offer');
  notify('open');
  notify('input:playing');
  feed.receive({ type: 'state', state: emptyBrowserState });
  assert.equal(closed, 2);
  assert.deepEqual(events.slice(-2), ['webrtc-end', 'state']);
});

test('video signaling is bound to the SSE login, thread, allowed origin and subscription lifetime', async (t) => {
  const [{ threadRoutes }, { errorHandler }, { randomUUID }] =
    await Promise.all([
      import('./routes.js'),
      import('../../middleware/error-handler.js'),
      import('node:crypto'),
    ]);
  const origin = 'http://localhost:5173';
  const thread = 'abcdefghijklmnop';
  const app = threadRoutes(
    {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => ({
          user: { id: 'alice' },
          session: { id: headers.get('x-test-session') || 'one' },
        }),
      },
    } as unknown as Parameters<typeof threadRoutes>[0],
    {
      getBrowserState: async () => emptyBrowserState,
      subscribeBrowser: async () => () => {},
    } as unknown as Parameters<typeof threadRoutes>[1],
    [origin],
  );
  app.onError(errorHandler);
  const response = await app.request('/' + thread + '/browser/events');
  const reader = response.body!.getReader();
  t.after(() => reader.cancel());
  await reader.read(); // connection heartbeat
  const line = new TextDecoder().decode((await reader.read()).value);
  const { id } = JSON.parse(line.split('data: ')[1]);
  const post = async (target = thread, login = 'one', source = origin) =>
    (
      await app.request('/' + target + '/browser/webrtc', {
        method: 'POST',
        headers: {
          origin: source,
          'x-test-session': login,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ id, attempt: randomUUID() }),
      })
    ).status;
  assert.equal(await post(), 200);
  assert.equal(await post(thread, 'two'), 403);
  assert.equal(await post('ponmlkjihgfedcba'), 403);
  assert.equal(await post(thread, 'one', 'http://other.example'), 403);
  await reader.cancel();
  assert.equal(await post(), 403);
});
