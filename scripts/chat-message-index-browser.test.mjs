/** Real Chromium checks against the production renderer; no API credentials or model calls. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
const webRoot = fileURLToPath(new URL('../apps/web/', import.meta.url));
const webRequire = createRequire(
  new URL('../apps/web/package.json', import.meta.url),
);
const serverRequire = createRequire(
  new URL('../apps/server/package.json', import.meta.url),
);
const load = (name) => import(pathToFileURL(webRequire.resolve(name)).href);
const [
  { createServer },
  { default: react },
  { default: tailwindcss },
  { default: playwright },
] = await Promise.all([
  load('vite'),
  load('@vitejs/plugin-react'),
  load('@tailwindcss/vite'),
  import(pathToFileURL(serverRequire.resolve('playwright-core')).href),
]);

test(
  'thread index previews final replies and jumps to either side of a turn',
  { timeout: 120000 },
  async (t) => {
    const fixture = await mkdtemp(path.join(webRoot, '.chat-index-test-'));
    let vite;
    let browser;
    t.after(async () => {
      await browser?.close();
      await vite?.close();
      await rm(fixture, { recursive: true, force: true });
    });
    const entry = `import React from 'react';
import {createRoot} from 'react-dom/client';
import {ChatThreadView} from '/src/components/chat/chat-thread-view';
import {ThemeProvider} from '/src/components/theme/theme-provider';
import {initializeI18n} from '/src/i18n';
import '/src/index.css';
const text = text => ({ type: 'text', state: 'done', text });
function turn(n) {
  const id = 'turn-' + n;
  const group = {type: 'data-tool-summary', data: {toolCallId:id, revision:id, name:'read_file', category:'read', displayDescription:'report.pdf', state:'output-available'}};
  const user = n === 3 ? '<attachment path="/.uploads/code/report.pdf" mimeType="application/pdf"></attachment>'
    : n + ' 请帮我整理本周项目进度，以及下周的工作计划。';
  return {id, revision:id, assetRevision:'', user:{id,role:'user',parts:[text(user)]},
    assistant:{id:id+'-reply', role:'assistant', parts:[
      text('正在收集项目记录。'), group,
      text('**第 ' + n + ' 周**完成了任务分组和消息搜索，已在测试环境通过验证。下周将继续完善文件预览、项目归档和成员权限，并复查移动端的交互体验。')
    ]}};
}
function App(){
  const [start,setStart] = React.useState(1);
  const [status,setStatus] = React.useState('running');
  window.finish = () => setStatus('success');
  const chat = {
    turns:Array.from({length:13-start},(_,i)=>turn(i+start)),
    thread:{status}, activeTurnId:'turn-12', toolInteractions:[],
    hasEarlier:start===1, loadEarlier:async()=>setStart(-39),
  };
  return <main className="@container/chat flex h-dvh flex-col bg-card">
    <ChatThreadView chat={chat} threadId="thread" composer={<div style={{height:120}}/>}/>
  </main>;
}
await initializeI18n();
createRoot(document.getElementById('root')).render(<ThemeProvider><App/></ThemeProvider>);`;
    await writeFile(path.join(fixture, 'entry.tsx'), entry);
    const entryUrl =
      '/' + path.relative(webRoot, path.join(fixture, 'entry.tsx'));
    vite = await createServer({
      root: webRoot,
      configFile: false,
      envFile: false,
      cacheDir: path.join(fixture, 'node_modules/.vite'),
      resolve: { alias: { '@': path.join(webRoot, 'src') } },
      plugins: [
        react(),
        tailwindcss(),
        {
          name: 'chat-index-test',
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              if (req.url?.split('?')[0] !== '/') return next();
              res.setHeader('Content-Type', 'text/html');
              res.end(
                await server.transformIndexHtml(
                  '/',
                  '<!doctype html><html><body><div id="root"></div><script type="module" src="' +
                    entryUrl +
                    '"></script></body></html>',
                ),
              );
            });
          },
        },
      ],
      server: { host: '127.0.0.1', port: 0 },
    });
    await vite.listen();
    const port = vite.httpServer.address().port;
    browser = await playwright.chromium.launch({
      headless: true,
      executablePath:
        process.env.CHROME_PATH ||
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    const page = await browser.newPage({
      viewport: { width: 1100, height: 800 },
      locale: 'zh-CN',
      colorScheme: 'dark',
      reducedMotion: 'reduce',
    });
    page.setDefaultTimeout(10000);
    page.setDefaultNavigationTimeout(30000);
    const errors = [];
    const origin = 'http://127.0.0.1:' + port;
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(origin);
    const nav = page.getByRole('navigation', { name: '消息索引' });
    const markers = nav.getByRole('button', { name: /^跳至第/ });
    const question = nav.getByRole('button', { name: '跳至用户消息' });
    const answer = nav.getByRole('button', { name: '跳至最终回复' });
    const active = nav.locator('[aria-current="location"]');
    const row = page.locator('[data-chat-turn="turn-5"]');
    const reply = row.locator('[data-chat-reply]');
    await active.waitFor();
    assert.equal(await markers.count(), 12);
    const rail = nav.locator('[data-slot="scroll-area-viewport"]');
    await page.waitForFunction(() => {
      const rail = document.querySelector('nav [data-slot="scroll-area-viewport"]')?.getBoundingClientRect();
      return rail && Math.abs(rail.y + rail.height/2 - 340) < 2;
    });
    const bounds = await rail.boundingBox();
    assert.ok(
      bounds.x < 24 && Math.abs(bounds.y + bounds.height / 2 - 340) < 2,
    );
    await markers.nth(11).hover();
    await question.waitFor();
    assert.equal(await answer.count(), 0);
    await page.evaluate(() => window.finish());
    await answer.waitFor();
    await markers.nth(2).hover();
    assert.equal(await question.innerText(), 'report.pdf');
    await markers.nth(4).hover();
    assert.match(await question.innerText(), /^5 /);
    assert.match(await answer.innerText(), /^第 5 周完成/);
    assert.doesNotMatch(await answer.innerText(), /正在收集|\*\*/);
    const mark = await markers.nth(4).boundingBox();
    const card = await question.locator('..').boundingBox();
    assert.ok(
      Math.abs(mark.y + mark.height / 2 - card.y - card.height / 2) < 2,
    );
    if (process.env.INDEX_SCREENSHOT)
      await page.screenshot({ path: process.env.INDEX_SCREENSHOT });
    await answer.click();
    await page.waitForFunction(() =>
      document.activeElement.hasAttribute('data-chat-reply'),
    );
    assert.ok(Math.abs((await reply.boundingBox()).y - 24) < 2);
    await markers.nth(4).click();
    assert.ok(Math.abs((await row.boundingBox()).y - 24) < 2);
    await markers.nth(4).and(active).waitFor();
    await markers.nth(6).hover();
    await question.click();
    assert.ok(
      Math.abs(
        (await page.locator('[data-chat-turn="turn-7"]').boundingBox()).y - 24,
      ) < 2,
    );
    await markers.nth(3).focus();
    await page.keyboard.press('ArrowDown');
    assert.match(await question.innerText(), /^5 /);
    await page.keyboard.press('Escape');
    await question.waitFor({ state: 'hidden' });
    await markers.first().click();
    await page.locator('[data-chat-turn="turn--39"]').waitFor();
    assert.equal(await markers.count(), 52);
    assert.ok(
      Math.abs(
        (await page.locator('[data-chat-turn="turn-1"]').boundingBox()).y - 24,
      ) < 2,
    );
    await page.mouse.move(650, 300);
    const viewport = page.locator('[data-slot="scroll-area-viewport"]').filter({
      has: page.locator('[data-chat-messages]'),
    });
    await viewport.evaluate((element) => {
      element.scrollTop = 0;
    });
    await markers.first().and(active).waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector('nav [data-slot="scroll-area-viewport"]')
          .scrollTop === 0,
    );
    await viewport.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await markers.last().and(active).waitFor();
    await page.waitForFunction(() => {
      const element = document.querySelector(
        'nav [data-slot="scroll-area-viewport"]',
      );
      return (
        element.scrollTop + element.clientHeight >= element.scrollHeight - 1
      );
    });
    await page.setViewportSize({ width: 360, height: 560 });
    await markers.nth(40).hover();
    await question.waitFor();
    const box = await question.boundingBox();
    assert.ok(box.x + box.width <= 360);
    await page.emulateMedia({
      reducedMotion: 'no-preference',
      colorScheme: 'light',
    });
    await markers.nth(43).hover();
    if (process.env.INDEX_SCREENSHOT)
      await page.screenshot({
        path: process.env.INDEX_SCREENSHOT + '.narrow.png',
      });
    await answer.click();
    await page.waitForFunction(() => {
      const target = document.querySelector(
        '[data-chat-turn="turn-4"] [data-chat-reply]',
      );
      return Math.abs(target.getBoundingClientRect().top - 24) < 2;
    });
    const touch = await browser.newPage({
      viewport: { width: 390, height: 720 },
      hasTouch: true,
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    });
    touch.on('pageerror', (e) => errors.push(e.message));
    await touch.goto(origin);
    await touch.getByRole('button', { name: '跳至第 5 轮对话' }).tap();
    await touch.getByRole('button', { name: '跳至最终回复' }).tap();
    const touchReply = touch.locator(
      '[data-chat-turn="turn-5"] [data-chat-reply]',
    );
    assert.ok(Math.abs((await touchReply.boundingBox()).y - 24) < 2);
    assert.deepEqual(errors, []);
  },
);
