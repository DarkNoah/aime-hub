// node --import tsx --test scripts/browser-webrtc.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { errorHandler } from '../apps/server/src/middleware/error-handler.ts';
import { realtimeRoutes } from '../apps/server/src/modules/realtime/routes.ts';
import { threadRoutes } from '../apps/server/src/modules/threads/routes.ts';
import {
  createBrowserDriver,
  ThreadBrowserSession,
} from '../apps/server/src/modules/threads/browser/session.ts';
import { UserBrowser } from '../apps/server/src/modules/threads/browser/user-browser.ts';

const webRoot = fileURLToPath(new URL('../apps/web/', import.meta.url));
const fromWeb = createRequire(
  new URL('../apps/web/package.json', import.meta.url),
);
const fromServer = createRequire(
  new URL('../apps/server/package.json', import.meta.url),
);
const { createServer } = await import(
  pathToFileURL(fromWeb.resolve('vite')).href
);
const { chromium } = fromServer('playwright-core');
const { getRequestListener } = fromServer('@hono/node-server');

test(
  'remote panel decodes H.264, controls Chromium over SCTP, and returns to JPEG and HTTP',
  { timeout: 60000 },
  async (t) => {
    const work = await mkdtemp(join(tmpdir(), 'browser-video-'));
    const thread = 'abcdefghijklmnop';
    const owner = new UserBrowser(work, 'user');
    const driver = createBrowserDriver(thread, owner);
    const session = new ThreadBrowserSession(thread, driver);
    let vite, browser;
    t.after(async () => {
      await browser?.close();
      await vite?.close();
      await session.dispose();
      await owner.close();
      await rm(work, { recursive: true, force: true });
    });
    await session.action({
      kind: 'navigate',
      url:
        'data:text/html,' +
        encodeURIComponent(
          '<body style="background:#bb1111;margin:0"><input style="width:100%;height:90px"><script>onmousedown=()=>document.body.style.background="#11bb11"</script></body>',
        ),
    });
    const remote = (await driver.browser.getManagerForThread(thread)).getPage();
    const origins = [];
    let streaming = false;
    const inputs = [];
    let loggedIn = true;
    const auth = {
      api: {
        getSession: async () =>
          loggedIn
            ? {
                user: { id: 'user' },
                session: { id: 'session' },
              }
            : null,
      },
    };
    const routes = threadRoutes(
      auth,
      {
        getBrowserState: () => session.state(),
        subscribeBrowser: (_user, _id, send, active) =>
          session.subscribe(send, () => (streaming = active())),
        browserAction: (_user, _id, action, signal) => {
          inputs.push(action);
          return session.action(action, signal);
        },
      },
      origins,
    );
    const { Hono } = fromServer('hono');
    const app = new Hono();
    app.onError(errorHandler);
    app.route('/api/threads', routes);
    app.post('/fixture/action', async (c) => {
      await session.action(await c.req.json());
      return c.json({ ok: true });
    });
    app.route(
      '/api/realtime',
      realtimeRoutes(auth, (r) => app.fetch(r), origins),
    );
    const listen = getRequestListener(app.fetch);
    const entry = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { BrowserScreencast } from '/src/components/browser/screencast';
    import { createBrowserResource } from '/src/components/browser/resource';
    const resource=createBrowserResource('${thread}','session');
    window.resource=resource;
    const Native=window.RTCPeerConnection;
    window.RTCPeerConnection=class extends Native{constructor(...args){super(...args);window.peer=this}};
    window.fallback=[];
    window.jpegCount=0;
    resource.subscribeFrames(f=>{if(f)window.jpegCount++});
    createRoot(document.querySelector('main')).render(React.createElement(BrowserScreencast,{resource,interactive:true,preferVideo:true}));
  `;
    vite = await createServer({
      root: webRoot,
      esbuild: { jsx: 'automatic' },
      configFile: false,
      envFile: false,
      cacheDir: join(work, 'vite'),
      server: { host: '127.0.0.1', port: 0 },
      resolve: {
        alias: { '@': join(webRoot, 'src') },
        dedupe: ['react', 'react-dom'],
      },
      plugins: [
        {
          name: 'rtc-test',
          enforce: 'pre',
          resolveId(id) {
            id = id.replace(join(webRoot, 'src') + '/', '@/');
            if (['@/lib/rpc', '/rtc-entry.js'].includes(id)) return '\0' + id;
          },
          load(id) {
            if (id === '\0/rtc-entry.js') return entry;
            if (id === '\0@/lib/rpc')
              return `export const api={threads:{browser:{state:async()=>({status:'waiting'}),action:async({body})=>{window.fallback.push(body);await fetch('/fixture/action',{method:'POST',body:JSON.stringify(body)})}}}};export const apiErrorCode=()=>undefined;`;
          },
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              if (
                req.url.startsWith('/api/') ||
                req.url === '/fixture/action'
              ) {
                return listen(req, res);
              }
              if (req.url !== '/') return next();
              res.setHeader('Content-Type', 'text/html');
              res.end(
                await server.transformIndexHtml(
                  '/',
                  `<!doctype html><link rel="icon" href="data:,"><style>canvas{width:640px;height:360px}video{pointer-events:none;position:absolute;top:0;left:0}</style><main></main><script type="module" src="/rtc-entry.js"></script>`,
                ),
              );
            });
          },
        },
      ],
    });
    await vite.listen();
    origins.push('http://127.0.0.1:' + vite.httpServer.address().port);
    browser = await chromium.launch({
      headless: true,
      executablePath: chromium.executablePath(),
    });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(origins[0]);
    await page.waitForFunction(() => window.jpegCount > 0, null, {
      timeout: 15000,
    });
    await page.waitForFunction(
      () =>
        document.querySelector('video')?.videoWidth > 0 &&
        !document.querySelector('video').hidden,
      null,
      { timeout: 15000 },
    );
    const codec = await page.evaluate(async () => {
      const stats = await window.peer.getStats();
      const received = [...stats.values()].find(
        (x) =>
          x.type === 'inbound-rtp' && x.kind === 'video' && x.framesDecoded,
      );
      return stats.get(received.codecId).mimeType;
    });
    assert.equal(codec.toLowerCase(), 'video/h264');
    // Leave a static page untouched beyond the mute watchdog, then trigger
    // isolated paints. No cursor animation or second change should be needed.
    await page.waitForTimeout(5000);
    for (let i = 0; i < 4; i++) {
      await remote.evaluate((i) => {
        document.body.style.background = i % 2 ? '#bb1111' : '#1111bb';
      }, i);
      await page.waitForFunction(
        (i) => {
          const c = document.createElement('canvas').getContext('2d');
          c.drawImage(document.querySelector('video'), 0, 0, 10, 10);
          return c.getImageData(5, 5, 1, 1).data[i % 2 ? 0 : 2] > 130;
        },
        i,
        { timeout: 2500 },
      );
    }
    await page.locator('canvas').click({ position: { x: 150, y: 25 } });
    await page.keyboard.insertText('手动输入');
    await remote.waitForFunction(
      () => document.querySelector('input').value === '手动输入',
      null,
      { timeout: 5000 },
    );
    await page.waitForFunction(
      () => {
        const c = document.createElement('canvas').getContext('2d');
        c.drawImage(document.querySelector('video'), 0, 0, 10, 10);
        return c.getImageData(5, 5, 1, 1).data[1] > 120;
      },
      null,
      { timeout: 5000 },
    );
    assert.ok(streaming);
    assert.deepEqual(await page.evaluate(() => window.fallback), []);
    assert.equal(
      inputs.find((x) => x.event?.type === 'mousePressed').event.x,
      300,
    );
    const count = await page.evaluate(() => window.jpegCount);
    const videoStats = () =>
      page.evaluate(async () => {
        const received = [...(await window.peer.getStats()).values()].find(
          (x) => x.type === 'inbound-rtp' && x.kind === 'video',
        );
        return {
          frames: received.framesDecoded,
          bytes: received.bytesReceived,
          time: performance.now(),
        };
      });
    const before = await videoStats();
    await remote.evaluate(
      () =>
        new Promise((resolve) => {
          const start = performance.now();
          function paint(now) {
            document.body.style.background =
              'hsl(' + Math.round(now - start) + 'deg 75% 45%)';
            if (now - start < 2000) requestAnimationFrame(paint);
            else resolve();
          }
          requestAnimationFrame(paint);
        }),
    );
    const after = await videoStats();
    t.diagnostic(
      'Animated page received ' +
        (after.frames - before.frames) +
        ' H.264 frames over ' +
        Math.round(after.time - before.time) +
        ' ms',
    );
    assert.ok(after.frames - before.frames >= 10);
    for (let i = 0; i < 6; i++) {
      await remote.evaluate(
        (i) =>
          (document.body.style.background = 'rgb(0,0,' + (155 + i * 10) + ')'),
        i,
      );
      await page.waitForTimeout(100);
    }
    assert.equal(await page.evaluate(() => window.jpegCount), count);
    // Arbitrary panel sizes can be odd. Coordinates are in CSS pixels,
    // even though H.264 uses an even, scaled output size.
    await session.action({ kind: 'resize', width: 801, height: 451 });
    await page.waitForFunction(
      () => {
        const video = document.querySelector('video');
        return video.videoWidth === 802 && video.videoHeight === 452;
      },
      null,
      { timeout: 6000 },
    );
    await page.locator('canvas').click({ position: { x: 320, y: 180 } });
    await remote.waitForFunction(
      () => document.body.style.background === 'rgb(17, 187, 17)',
      null,
      { timeout: 5000 },
    );
    const click = inputs.filter((x) => x.event?.type === 'mousePressed').at(-1);
    assert.ok(
      Math.abs(click.event.x - 400.5) < 1 &&
        Math.abs(click.event.y - 225.5) < 1,
    );
    await remote.evaluate(() => (document.body.style.background = '#1111dd'));
    await page.waitForFunction(
      () => {
        const c = document.createElement('canvas').getContext('2d');
        c.drawImage(document.querySelector('video'), 0, 0, 10, 10);
        return c.getImageData(5, 5, 1, 1).data[2] > 150;
      },
      null,
      { timeout: 5000 },
    );
    await page.evaluate(() => window.peer.close());
    await page.waitForFunction(
      (count) =>
        document.querySelector('video').hidden &&
        window.jpegCount > count &&
        document
          .querySelector('canvas')
          .getContext('2d')
          .getImageData(300, 300, 1, 1).data[2] > 150,
      count,
      { timeout: 8000 },
    );
    await page.locator('canvas').click({ position: { x: 100, y: 75 } });
    await page.waitForFunction(
      () => window.fallback.some((x) => x.event?.type === 'mouseReleased'),
      null,
      { timeout: 5000 },
    );
    await remote.waitForFunction(
      () => document.body.style.background === 'rgb(17, 187, 17)',
      null,
      { timeout: 5000 },
    );
    // A new subscription negotiates a new peer. Logout must terminate both
    // transports as soon as the next input is received.
    await page.reload();
    await page.waitForFunction(
      () =>
        document.querySelector('video')?.videoWidth &&
        !document.querySelector('video').hidden,
      null,
      { timeout: 15000 },
    );
    loggedIn = false;
    const delivered = inputs.length;
    await page.evaluate(() =>
      window.resource.action({ kind: 'text', text: 'revoked' }),
    );
    await page.waitForFunction(
      () =>
        window.resource.getSnapshot().connection === 'forbidden' &&
        document.querySelector('video').hidden,
      null,
      { timeout: 5000 },
    );
    assert.equal(inputs.length, delivered);
    assert.deepEqual(errors, []);
  },
);
