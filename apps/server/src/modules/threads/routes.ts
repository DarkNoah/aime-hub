import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Auth } from '@aime/auth';
import { requireSession, type HttpEnv } from '../../http.js';
import type { ThreadService } from './service.js';
import { streamThreadNavigation } from './navigation-route.js';
import { eventStream } from './event-stream.js';
import { fileRoutes } from '../files/routes.js';
import { ThreadError } from './errors.js';
import { BrowserVideoFeed } from './browser/video-feed.js';

const signalSchema = z.object({
  id: z.string().uuid(),
  attempt: z.string().uuid(),
  sdp: z.string().min(1).max(60000).optional(),
});

export function threadRoutes(
  auth: Auth,
  service: ThreadService,
  webOrigins: readonly string[] = [],
) {
  const router = new Hono<HttpEnv>();
  const videoFeeds = new Map<string, BrowserVideoFeed>();
  const authorizeThreadStream =
    (headers: Headers, userId: string, threadId: string) => async () => {
      const session = await auth.api.getSession({ headers });
      if (session?.user.id !== userId) return 'expired' as const;
      try {
        await service.getThreadSummary(userId, threadId);
      } catch {
        return 'revoked' as const;
      }
    };
  router.get('/events', requireSession(auth), (c) =>
    streamThreadNavigation(auth, service, c.req.raw, c.get('userId')),
  );
  router.route('/:threadId/files', fileRoutes(auth, service, webOrigins));
  router.get(
    '/:threadId/turns/:turnId/media',
    requireSession(auth),
    async (c) => {
      const index = (name: string) => {
        const value = c.req.query(name);
        if (value === undefined) return undefined;
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 0)
          throw new ThreadError('VALIDATION_ERROR');
        return parsed;
      };
      const media = await service.getTurnMedia(
        c.get('userId'),
        c.req.param('threadId'),
        c.req.param('turnId'),
        {
          messageId: c.req.query('messageId') ?? '',
          partIndex: index('partIndex'),
          toolCallId: c.req.query('toolCallId'),
          contentIndex: index('contentIndex'),
        },
        c.req.query('cursor'),
      );
      const headers = new Headers({
        'Content-Type': /^[\w.+-]+\/[\w.+-]+$/.test(media.mediaType)
          ? media.mediaType
          : 'application/octet-stream',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'Accept-Ranges': 'bytes',
      });
      // Native media elements can request a byte range when seeking legacy audio.
      const range = c.req.header('Range');
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        const length = media.data.length;
        const start = match?.[1]
          ? Number(match[1])
          : Math.max(0, length - Number(match?.[2]));
        const end =
          match?.[1] && match[2]
            ? Math.min(Number(match[2]), length - 1)
            : length - 1;
        if (
          !match ||
          (!match[1] && !match[2]) ||
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          start > end ||
          start >= length
        ) {
          headers.set('Content-Range', `bytes */${length}`);
          return new Response(null, { status: 416, headers });
        }
        headers.set('Content-Range', `bytes ${start}-${end}/${length}`);
        headers.set('Content-Length', String(end - start + 1));
        return new Response(
          new Uint8Array(media.data.subarray(start, end + 1)),
          { status: 206, headers },
        );
      }
      headers.set('Content-Length', String(media.data.length));
      return new Response(new Uint8Array(media.data), { headers });
    },
  );
  router.post(
    '/:threadId/browser/webrtc',
    bodyLimit({ maxSize: 64 * 1024 }),
    async (c) => {
      if (!webOrigins.includes(c.req.header('Origin') ?? ''))
        throw new ThreadError('FORBIDDEN', 403);
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      if (!session) throw new ThreadError('UNAUTHORIZED', 401);
      const body = signalSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) throw new ThreadError('VALIDATION_ERROR');
      const { id, attempt, sdp } = body.data;
      const feed = videoFeeds.get(id);
      if (
        !feed ||
        feed.threadId !== c.req.param('threadId') ||
        feed.sessionId !== session.session.id ||
        feed.userId !== session.user.id
      )
        throw new ThreadError('FORBIDDEN', 403);
      if (!sdp) {
        feed.stop(attempt);
        return c.json({ ok: true });
      }
      await service.getBrowserState(feed.userId, feed.threadId);
      if (videoFeeds.get(id) !== feed)
        throw new ThreadError('BROWSER_VIDEO_UNAVAILABLE', 409);
      const active = [...videoFeeds.values()].filter((item) => item.active);
      if (
        active.length >= 16 ||
        active.filter((item) => item.userId === feed.userId).length >= 3
      )
        throw new ThreadError('BROWSER_VIDEO_UNAVAILABLE', 429);
      return c.json({ sdp: await feed.start(attempt, sdp) });
    },
  );
  router.get('/:threadId/browser/events', async (c) => {
    const getSession = () =>
      auth.api.getSession({ headers: c.req.raw.headers });
    const login = await getSession();
    if (!login) throw new ThreadError('UNAUTHORIZED', 401);
    const userId = login.user.id;
    const threadId = c.req.param('threadId');
    if (!/^(?:schedule:)?[a-zA-Z0-9_-]{16}$/.test(threadId))
      throw new ThreadError('THREAD_NOT_FOUND', 404);
    await service.getBrowserState(userId, threadId);
    const response = eventStream(
      c.req.raw.signal,
      async (send, close) => {
        const feed = new BrowserVideoFeed(
          threadId,
          login.session.id,
          userId,
          send,
          async (action, signal) => {
            const current = await getSession();
            if (signal.aborted) return;
            if (
              current?.session.id !== login.session.id ||
              current.user.id !== userId
            ) {
              send('expired', {});
              close();
              return;
            }
            try {
              await service.browserAction(userId, threadId, action, signal);
            } catch (error) {
              if (
                !(error instanceof ThreadError) ||
                ![401, 403, 404].includes(error.status)
              )
                throw error;
              send('revoked', {});
              close();
            }
          },
        );
        const unsubscribe = await service.subscribeBrowser(
          userId,
          threadId,
          feed.receive,
          feed.videoActive,
        );
        if (process.env.CHAT_BROWSER_WEBRTC !== 'false') {
          videoFeeds.set(feed.id, feed);
          send('webrtc', { id: feed.id });
        }
        return () => {
          videoFeeds.delete(feed.id);
          unsubscribe();
          feed.stop();
        };
      },
      async () => {
        const session = await getSession();
        if (
          !session ||
          session.user.id !== userId ||
          session.session.id !== login.session.id
        )
          return 'expired';
        try {
          await service.getBrowserState(userId, threadId);
        } catch {
          return 'revoked';
        }
      },
    );
    response.headers.set('Cache-Control', 'no-store, no-transform');
    return response;
  });
  router.get(
    '/:threadId/command-output/:kind/:id',
    requireSession(auth),
    async (c) => {
      const userId = c.get('userId');
      const { threadId, kind, id } = c.req.param();
      if (!/^(?:schedule:)?[a-zA-Z0-9_-]{16}$/.test(threadId))
        throw new ThreadError('THREAD_NOT_FOUND', 404);
      if (
        !(kind === 'task' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) &&
        !(
          kind === 'session' &&
          /^[1-9]\d{0,9}$/.test(id) &&
          Number(id) <= 2_147_483_647
        )
      )
        throw new ThreadError('VALIDATION_ERROR');
      await service.getThreadSummary(userId, threadId);
      const response = eventStream(
        c.req.raw.signal,
        (send, close) =>
          service.subscribeCommandOutput(
            userId,
            threadId,
            kind === 'session' ? Number(id) : id,
            (frame) => send('output', frame),
            () => {
              send('revoked', {});
              close();
            },
          ),
        authorizeThreadStream(c.req.raw.headers, userId, threadId),
      );
      response.headers.set('Cache-Control', 'no-store, no-transform');
      return response;
    },
  );
  router.get('/:threadId/messages', requireSession(auth), async (c) => {
    const userId = c.get('userId');
    const threadId = c.req.param('threadId');
    if (!/^(?:schedule:)?[a-zA-Z0-9_-]{16}$/.test(threadId))
      throw new ThreadError('THREAD_NOT_FOUND', 404);
    await service.getThreadSummary(userId, threadId);
    const summary = c.req.query('view') === 'summary';
    return eventStream(
      c.req.raw.signal,
      (send, close, sendStreaming) =>
        service.subscribe(
          userId,
          threadId,
          (snapshot, initial) => {
            if (!summary)
              send(
                initial ? 'snapshot' : 'update',
                service.publicSnapshot(snapshot),
              );
          },
          (code) => {
            send('revoked', { code: code ?? 'PROJECT_NOT_FOUND' });
            close();
          },
          (event) => sendStreaming('speech', event),
          summary
            ? (snapshot, initial) =>
                send(initial ? 'snapshot' : 'update', snapshot)
            : undefined,
        ),
      authorizeThreadStream(c.req.raw.headers, userId, threadId),
    );
  });
  return router;
}
