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
  'send while running, consume and handle delayed acknowledgements',
  { timeout: 100000 },
  async (t) => {
    const fixture = await mkdtemp(path.join(webRoot, '.queue-test-'));
    let vite, browser;
    t.after(async () => {
      await browser?.close();
      await vite?.close();
      await rm(fixture, { recursive: true, force: true });
    });
    await writeFile(
      path.join(fixture, 'transport.ts'),
      `
export class SharedEventSource extends EventTarget {
 constructor(){super();window.source=this;queueMicrotask(()=>this.dispatchEvent(new MessageEvent('snapshot',{data:JSON.stringify(window.snapshot)})));}
 close(){}
}`,
    );
    await writeFile(
      path.join(fixture, 'entry.tsx'),
      `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ChatComposer} from '/src/components/chat/chat-composer';
import {ChatQueue} from '/src/components/chat/chat-queue';
import {useThreadChat} from '/src/components/chat/use-thread-chat';
import {chatApi} from '/src/components/chat/api';
import {SessionContext} from '/src/features/auth/session-context';
import {AvailableModelsProvider} from '/src/features/models/available-models-provider';
import {PersonalChatSettingsProvider} from '/src/components/chat/personal-chat-settings-provider';
import {ThemeProvider} from '/src/components/theme/theme-provider';
import {initializeI18n} from '/src/i18n';
import '/src/index.css';

// The native FIFO count excludes immediate inputs.
window.snapshot={thread:{id:'thread',title:'Fixture',status:'running',projectId:null,queue:[],queueCount:0},activeMessageId:'assistant',activeTurnId:'turn',thinking:true,canContinue:false,turns:[],toolInteractions:[],history:{cursor:null,hasMore:false}};
window.sent=[];
window.publish=(queue)=>{
  window.snapshot.thread={...window.snapshot.thread,queue};
  window.source.dispatchEvent(new MessageEvent('update',{data:JSON.stringify(window.snapshot)}));
};
chatApi.run=async(threadId,input)=>{
 // The POST returns the thread as it was before the queue event.
 const previous=window.snapshot.thread;
 window.sent.push(input);
 window.publish([...previous.queue,{...input,text:input.parts[0].text,createdAt:new Date().toISOString()}]);
 if (window.sent.length === 2) await new Promise(resolve=>{window.finish=resolve});
 return previous;
};
function App(){
 const chat=useThreadChat('thread',undefined,{receiveSpeech:false});
 if(!chat.thread) return null;
 return <main style={{maxWidth:760,margin:'24px auto',padding:16}}>
 <ChatComposer threadId="thread" running onStop={async()=>{}} onSend={chat.send} queue={<ChatQueue thread={chat.thread}/>}/>
 </main>;
}
await initializeI18n();
createRoot(document.getElementById('root')).render(<SessionContext.Provider value={{data:{session:{id:'fixture-session'},user:{id:'fixture-user'}}}}><ThemeProvider><AvailableModelsProvider><PersonalChatSettingsProvider><App/></PersonalChatSettingsProvider></AvailableModelsProvider></ThemeProvider></SessionContext.Provider>);
`,
    );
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
        dedupe: ['react', 'react-dom'],
      },
      optimizeDeps: { exclude: ['@tldraw/assets'] },
      plugins: [
        react(),
        tailwindcss(),
        {
          name: 'queue-test',
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              if (req.url?.startsWith('/api/')) {
                const routes = {
                  'threads/preferences': {
                    agentId: null,
                    model: null,
                    reasoningEffort: 'auto',
                  },
                  'providers/available': { providers: [], defaults: {} },
                  'agents/available': { agents: [], defaultAgentId: null },
                  'threads/skills': { skills: [] },
                };
                res.setHeader('Content-Type', 'application/json');
                res.end(
                  JSON.stringify({
                    json: routes[req.url.replace('/api/rpc/', '')] ?? {},
                  }),
                );
                return;
              }
              if (req.url?.split('?')[0] !== '/') return next();
              res.setHeader('Content-Type', 'text/html');
              res.end(
                await server.transformIndexHtml(
                  '/',
                  '<!doctype html><html><body><div id="root"></div><script type="module" src="/' +
                    path.relative(webRoot, path.join(fixture, 'entry.tsx')) +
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
      viewport: { width: 1100, height: 780 },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.setDefaultTimeout(30000);
    await page.goto('http://127.0.0.1:' + vite.httpServer.address().port);
    const field = page.locator('textarea');
    const send = page.getByRole('button', {
      name: '下一步立即插入',
      exact: true,
    });
    const queue = page.getByText('消息队列 · 1', { exact: true });
    await field.fill('第一条补充');
    await send.click();
    await page.waitForFunction(
      () => document.querySelector('textarea').value === '',
    );
    assert.equal(await page.evaluate(() => window.sent[0].isImmediate), true);
    await queue.waitFor();
    assert.equal(
      await page
        .getByRole('button', { name: '立即', exact: true })
        .getAttribute('aria-pressed'),
      'true',
    );
    await field.fill('第二条补充');
    await field.press('Enter');
    await page.getByText('消息队列 · 2', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.sent[1].isImmediate), true);
    await page.evaluate(() =>
      window.publish(window.snapshot.thread.queue.slice(1)),
    );
    await queue.waitFor();
    assert.deepEqual(
      await page.getByRole('button', { name: /^编辑消息：/ }).allTextContents(),
      ['第二条补充'],
    );
    await page.evaluate(() => window.publish([]));
    await page.getByText(/消息队列 ·/).waitFor({ state: 'detached' });
    await page.evaluate(() => window.finish());
    await page.waitForFunction(
      () => document.querySelector('textarea').value === '',
    );
    assert.equal(
      await page.getByText(/消息队列 ·/).count(),
      0,
      'delayed send acknowledgement must not restore consumed items',
    );
    assert.deepEqual(errors, []);
  },
);
