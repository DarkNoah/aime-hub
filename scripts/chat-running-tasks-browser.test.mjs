/** Real workspace panels and task rows, with a controllable realtime transport. */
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
  'task rows preview independent live output in a collapsed workspace and a compact sheet',
  { timeout: 120000 },
  async (t) => {
    const fixture = await mkdtemp(path.join(webRoot, '.task-preview-test-'));
    let vite, browser;
    t.after(async () => {
      await browser?.close();
      await vite?.close();
      await rm(fixture, { recursive: true, force: true });
    });
    await writeFile(
      path.join(fixture, 'transport.ts'),
      `
window.feeds=new Set();
export class SharedEventSource extends EventTarget {
 constructor(url){super();this.url=url;window.feeds.add(this);}
 close(){window.feeds.delete(this);}
}
window.emit=frame=>[...window.feeds][0].dispatchEvent(new MessageEvent('output',{data:JSON.stringify(frame)}));
`,
    );
    await writeFile(
      path.join(fixture, 'entry.tsx'),
      `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {createRootRoute,createRouter,RouterProvider} from '@tanstack/react-router';
import {chatApi} from '/src/components/chat/api';
import {ChatWorkspace} from '/src/components/chat/chat-workspace';
import {ChatRunningTasks} from '/src/components/chat/chat-running-tasks';
import {ChatMessages} from '/src/components/chat/chat-messages';
import {SessionContext} from '/src/features/auth/session-context';
import {PluginContext} from '/src/features/plugins/context';
import {ThemeProvider} from '/src/components/theme/theme-provider';
import {initializeI18n} from '/src/i18n';
import '/src/index.css';
localStorage.setItem('chat-workspace-layout:v1', JSON.stringify({mode:'collapsed',inspectorSize:42}));
window.actions=[];
const commands=[{sessionId:77,cmd:'printf sample',workdir:'/workspace',login:false,tty:false,status:'running',yield_time_ms:500}];
const initial=[
 {id:'native',toolCallId:'call1',toolName:'exec_command',args:{cmd:'pnpm run build',workdir:'./apps/web'},status:'running'},
 {id:'script',toolCallId:'call2',toolName:'exec',args:{code:'text(123)'},status:'running'},
 {id:'other',toolCallId:'call3',toolName:'job',args:{label:'进度任务',input:'输入文件'},status:'running',lastOutput:0}
];
function App(){
 const [tasks,setTasks]=React.useState(initial);
 const [id,setId]=React.useState('abcdefghijklmnop');
 window.switchThread=()=>setId('abcdefghijklmnox');
 window.update=(id,next)=>setTasks(items=>items.map(t=>t.id===id?{...t,...next}:t));
 const summaries=tasks.map(({args,lastOutput,result,...task})=>({...task,displayDescription:args.label||args.cmd||task.toolName,progressVersion:JSON.stringify(lastOutput)?.length}));
 const handles=commands.map(({cmd,...session})=>({...session,displayDescription:cmd}));
 chatApi.taskDetail=async(thread,id)=>[...tasks,...commands].find(t=>(t.id??t.sessionId)===id);
 const messages=tasks[0].status==='completed'?[{id:'completed',role:'assistant',parts:[{
   type:'data-background-task-completed', data:{taskId:'native',toolName:'exec_command',result:tasks[0].result}
 }]}]:[];
 return <main className="flex h-dvh flex-col">
  <ChatWorkspace threadId={id} tasks={[...summaries,...handles]} messages={messages}>
   <header className="flex gap-2 p-4"><ChatRunningTasks tasks={summaries} commands={handles}
     onStop={async id=>window.actions.push(id)} onCleanup={async id=>window.actions.push(id)} /></header>
   <ChatMessages messages={messages} threadId={id} running={false} activeMessageId={null} />
  </ChatWorkspace>
 </main>
}
const router=createRouter({routeTree:createRootRoute({component:App})});
await initializeI18n();
createRoot(document.getElementById('root')).render(<SessionContext.Provider value={{data:{session:{id:'session'},user:{role:'user'}}}}>
 <PluginContext.Provider value={{plugins:[]}}><ThemeProvider><RouterProvider router={router}/></ThemeProvider></PluginContext.Provider>
</SessionContext.Provider>);
`,
    );
    const entry = '/' + path.relative(webRoot, path.join(fixture, 'entry.tsx'));
    vite = await createServer({
      root: webRoot,
      configFile: false,
      envFile: false,
      cacheDir: path.join(fixture, 'node_modules/.vite'),
      resolve: {
        alias: {
          '@/components/realtime/event-source': path.join(
            fixture,
            'transport.ts',
          ),
          '@': path.join(webRoot, 'src'),
        },
      },
      plugins: [
        react(),
        tailwindcss(),
        {
          name: 'task-preview-test',
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              if (req.url !== '/') return next();
              res.setHeader('Content-Type', 'text/html');
              res.end(
                await server.transformIndexHtml(
                  '/',
                  '<!doctype html><html><body><div id="root"></div><script type="module" src="' +
                    entry +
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
    browser = await playwright.chromium.launch({
      headless: true,
      executablePath:
        process.env.CHROME_PATH ||
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    const page = await browser.newPage({
      viewport: { width: 1150, height: 800 },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(15000);
    await page.goto('http://127.0.0.1:' + vite.httpServer.address().port);
    const menu = page.getByRole('button', { name: /个运行中/ });
    const preview = page.getByRole('complementary', { name: '工具消息预览' });
    const choose = async (name) => {
      await menu.click();
      await page
        .getByRole('button', { name: '查看输入和输出 · ' + name })
        .click();
      await page
        .getByRole('dialog', { name: '后台任务' })
        .waitFor({ state: 'hidden' });
    };
    const feeds = () =>
      page.evaluate(() => [...window.feeds].map((f) => f.url));
    const emit = (frame) => page.evaluate((frame) => window.emit(frame), frame);
    await menu.click();
    await page.getByRole('button', { name: '停止并清理 · 77' }).click();
    await page.getByRole('button', { name: '停止 pnpm run build' }).click();
    assert.deepEqual(await page.evaluate(() => window.actions), [77, 'native']);
    assert.deepEqual(await feeds(), []);
    await page.keyboard.press('Escape');
    await choose('pnpm run build');
    await preview.getByText('正在等待命令返回输出…').waitFor();
    const command = preview
      .locator('pre code')
      .filter({ hasText: 'pnpm run build' });
    await command.waitFor();
    assert.deepEqual(await feeds(), [
      '/api/threads/abcdefghijklmnop/command-output/task/native',
    ]);
    await emit({ keep: 0, output: '第一行\n' });
    await emit({ keep: 4, output: '第二行' });
    await preview.getByText(/第一行\s*第二行/).waitFor();
    await emit({ keep: 0, output: '行内容\n'.repeat(100) + '最新一行' });
    const terminal = preview
      .locator('[data-slot="scroll-area-viewport"]')
      .filter({ hasText: '最新一行' })
      .last();
    await terminal.waitFor();
    assert.ok(
      await terminal.evaluate(
        (el) =>
          el.scrollTop > 0 &&
          el.scrollHeight - el.scrollTop - el.clientHeight < 3,
      ),
    );
    await terminal.evaluate(
      (el) =>
        new Promise((resolve) => {
          el.addEventListener(
            'scroll',
            () => requestAnimationFrame(() => resolve()),
            { once: true },
          );
          el.scrollTop = 0;
        }),
    );
    await emit({ keep: 404, output: '\n末行' });
    await preview.getByText(/末行/).waitFor();
    assert.equal(await terminal.evaluate((el) => el.scrollTop), 0);
    await page.evaluate(() =>
      window.update('native', {
        status: 'completed',
        result: { output: '完成构建', exit_code: 0 },
      }),
    );
    await preview.getByText('完成构建').waitFor();
    await preview.getByText('退出码 0').waitFor();
    assert.deepEqual(await feeds(), []);
    await choose('printf sample');
    await preview.getByText('/workspace').waitFor();
    assert.deepEqual(await feeds(), [
      '/api/threads/abcdefghijklmnop/command-output/session/77',
    ]);
    await emit({ keep: 0, output: '命令进程输出' });
    await preview.getByText('命令进程输出').waitFor();
    if (process.env.PREVIEW_SCREENSHOT)
      await page.screenshot({ path: process.env.PREVIEW_SCREENSHOT });
    await page.getByRole('button', { name: /exec_command 后台任务/ }).click();
    await preview.getByText('完成构建').waitFor();
    await command.waitFor();
    assert.deepEqual(await feeds(), []);
    await choose('进度任务');
    await preview.getByText('0', { exact: true }).waitFor();
    await page.evaluate(() =>
      window.update('other', {
        lastOutput: { type: 'tool-output', payload: { output: '正在分析' } },
      }),
    );
    await preview.getByText('正在分析').waitFor();
    assert.deepEqual(await feeds(), []);
    assert.doesNotMatch(await preview.innerText(), /命令进程输出/);
    await choose('exec');
    await preview.getByText('JavaScript', { exact: true }).waitFor();
    await emit({ keep: 0, output: '脚本输出' });
    await preview.getByText('脚本输出').waitFor();
    await page.evaluate(() => window.switchThread());
    await preview.getByText(/点击后台任务/).waitFor();
    assert.deepEqual(await feeds(), []);
    await page.setViewportSize({ width: 390, height: 720 });
    await page.getByRole('complementary').waitFor({ state: 'hidden' });
    await choose('printf sample');
    const sheet = page.getByRole('dialog', { name: '工具消息预览' });
    await sheet.getByText('/workspace').waitFor();
    await emit({ keep: 0, output: '移动端输出' });
    await sheet.getByText('移动端输出').waitFor();
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => window.feeds.size === 0);
    assert.deepEqual(errors, []);
  },
);
