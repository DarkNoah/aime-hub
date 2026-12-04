// ZIPVOICE_TEST_MODEL_DIR contains the .wasm and .data files from the pinned
// k2-fsa/web-assembly-zh-en-tts-zipvoice Space. Inference and audio are real.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { createReadStream } from 'node:fs';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const webRoot = path.join(root, 'apps/web');
const webRequire = createRequire(path.join(webRoot, 'package.json'));
const serverRequire = createRequire(
  path.join(root, 'apps/server/package.json'),
);
const modelDir = process.env.ZIPVOICE_TEST_MODEL_DIR;
const modelPattern =
  /^https:\/\/huggingface\.co\/spaces\/k2-fsa\/web-assembly-zh-en-tts-zipvoice\/resolve\/a118980aaa8d985d10e57425c1fdc2301c05f4cc\//;

test(
  'message read-aloud downloads on demand, cancels, synthesizes and reuses cached ZipVoice files',
  {
    skip: !modelDir,
    timeout: 180000,
  },
  async (t) => {
    const { createServer } = await import(
      pathToFileURL(webRequire.resolve('vite')).href
    );
    const { default: tailwind } = await import(
      pathToFileURL(webRequire.resolve('@tailwindcss/vite')).href
    );
    const { chromium } = serverRequire('playwright-core');
    const fixture = await mkdtemp(path.join(webRoot, '.zipvoice-test-'));
    let browser, vite;
    t.after(async () => {
      await browser?.close();
      await vite?.close();
      await rm(fixture, { recursive: true, force: true });
    });
    await writeFile(
      path.join(fixture, 'index.html'),
      '<html><head><meta name="viewport" content="width=device-width"></head><body><main id="root"></main><script type="module" src="./entry.tsx"></script></body></html>',
    );
    await writeFile(
      path.join(fixture, 'entry.tsx'),
      `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ChatMessageActions} from '/src/components/chat/chat-message-actions';
import {RoomMessage} from '/src/pages/group-chats/components/room-message';
import '/src/index.css';
import {initializeI18n} from '/src/i18n';
import {Toaster} from 'sonner';
await initializeI18n();
const message = {id:'one',role:'assistant',parts:[{type:'reasoning',text:'hidden'},{type:'text',text:'你好，欢迎使用消息播报。\\n\\nHello, this is a second paragraph.'}]};
const roomMessage = {id:'two',senderKind:'user',senderId:'me',text:'This is another message.',createdAt:'2026-01-01T12:00:00Z'};
createRoot(document.querySelector('main')).render(<><Toaster/><ChatMessageActions message={message} streaming={false}/><RoomMessage message={roomMessage} userId="me" label="Me"/></>);`,
    );
    vite = await createServer({
      configFile: false,
      envFile: false,
      root: webRoot,
      cacheDir: path.join(fixture, 'node_modules/.vite'),
      resolve: {
        alias: { '@': path.join(webRoot, 'src') },
        dedupe: ['react', 'react-dom'],
      },
      optimizeDeps: {
        entries: [path.join(fixture, 'entry.tsx')],
        exclude: ['@tldraw/assets'],
      },
      server: {
        host: '127.0.0.1',
        port: 0,
        watch: null,
        headers: {
          'Cross-Origin-Embedder-Policy': 'credentialless',
          'Cross-Origin-Opener-Policy': 'same-origin',
        },
      },
      plugins: [
        tailwind(),
        {
          name: 'zipvoice-test-models',
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              const match =
                /^\/fixture-model\/(sherpa-onnx-wasm-main-tts\.(?:wasm|data))$/.exec(
                  req.url ?? '',
                );
              if (!match) return next();
              const filename = path.join(modelDir, match[1]);
              res.writeHead(200, {
                'Content-Length': (await stat(filename)).size,
                'Access-Control-Allow-Origin': '*',
              });
              const stream = createReadStream(filename);
              res.on('close', () => stream.destroy());
              stream.pipe(res);
            });
          },
        },
      ],
    });
    await vite.listen();
    const base = 'http://127.0.0.1:' + vite.httpServer.address().port;
    browser = await chromium.launch({
      executablePath:
        process.env.CHROME_PATH ??
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    const context = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    let mode = 'fail';
    const requests = [];
    await context.route(modelPattern, async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      requests.push(name);
      if (mode === 'fail') return route.abort();
      return route.fulfill({
        status: 302,
        headers: {
          location: base + '/fixture-model/' + name,
          'access-control-allow-origin': '*',
        },
      });
    });
    await context.addInitScript(() => {
      const original = AudioBufferSourceNode.prototype.start;
      window.played = [];
      AudioBufferSourceNode.prototype.start = function (...args) {
        const samples = this.buffer.getChannelData(0);
        window.played.push({
          rate: this.buffer.sampleRate,
          length: samples.length,
          audible: samples.some((value) => Math.abs(value) > 0.005),
        });
        return original.apply(this, args);
      };
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') t.diagnostic(message.text());
    });
    await page.goto(base + '/' + path.basename(fixture) + '/index.html');
    const buttons = page.getByRole('button', { name: '播报消息', exact: true });
    await buttons.first().waitFor();
    assert.equal(requests.length, 0);
    await buttons.first().click();
    await page.getByText('ZipVoice 模型下载失败，请检查网络后重试。').waitFor();
    mode = 'serve';
    await buttons.first().click();
    const panel = page.getByRole('region', { name: '播报消息' });
    await panel.getByRole('progressbar').waitFor();
    const bounds = await panel.boundingBox();
    assert.ok(
      bounds &&
        bounds.x >= 0 &&
        bounds.x + bounds.width <= 390 &&
        bounds.y + bounds.height <= 844,
    );
    await panel.getByRole('button', { name: '停止' }).click();
    await panel.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.played.length), 0);

    await buttons.first().click();
    await page.waitForFunction(() => window.played.length === 2, undefined, {
      timeout: 60000,
    });
    await panel.waitFor({ state: 'detached' });
    const audio = await page.evaluate(() => window.played);
    assert.ok(
      audio.every(
        (chunk) => chunk.audible && chunk.rate === 24000 && chunk.length > 1000,
      ),
    );
    t.diagnostic(JSON.stringify(audio));
    const downloads = requests.length;
    await page.reload();
    mode = 'fail';
    await buttons.first().click();
    await panel.getByText('正在合成').waitFor();
    // Starting another message must terminate the current worker, even mid-inference.
    await buttons.last().click();
    await panel.getByText('This is another message.').waitFor();
    await panel.getByText('正在播报').waitFor({ timeout: 60000 });
    await panel.getByRole('button', { name: '停止' }).click();
    await panel.waitFor({ state: 'detached' });
    assert.equal(requests.length, downloads);
    assert.equal(await page.evaluate(() => window.played.length), 1);
    assert.deepEqual(pageErrors, []);
  },
);
