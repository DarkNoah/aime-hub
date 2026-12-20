/** Production hook and renderers with an isolated transport/API fixture. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const webRoot = fileURLToPath(new URL('../apps/web/', import.meta.url));
const webRequire = createRequire(new URL('../apps/web/package.json', import.meta.url));
const serverRequire = createRequire(new URL('../apps/server/package.json', import.meta.url));
const load = (name) => import(pathToFileURL(webRequire.resolve(name)).href);
const [{ createServer }, { default: react }, { default: tailwindcss }, { default: playwright }] = await Promise.all([
  load('vite'), load('@vitejs/plugin-react'), load('@tailwindcss/vite'),
  import(pathToFileURL(serverRequire.resolve('playwright-core')).href),
]);

test('chat opens individual tool details only on click and follows the selected call during streaming', { timeout: 120000 }, async (t) => {
  const fixture = await mkdtemp(path.join(webRoot, '.tool-chain-test-'));
  let vite, browser;
  t.after(async () => {
    await Promise.allSettled([browser?.close(), vite?.close()]);
    await rm(fixture, { recursive: true, force: true });
  });
  await writeFile(path.join(fixture, 'transport.ts'), `
export class SharedEventSource extends EventTarget {
 constructor(){super();window.source=this;queueMicrotask(()=>this.dispatchEvent(new MessageEvent('snapshot',{data:JSON.stringify(window.snapshot)})));}
 close(){}
}`);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
  await writeFile(path.join(fixture, 'entry.tsx'), `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ChatTurns} from '/src/components/chat/chat-turns';
import {isThreadActive} from '@aime/shared/threads';
import {useThreadChat} from '/src/components/chat/use-thread-chat';
import {chatApi} from '/src/components/chat/api';
import {useMessagePreviewController} from '/src/components/chat/message-preview/use-message-preview';
import {ChatMessagePreview} from '/src/components/chat/message-preview/chat-message-preview';
import {MessagePreviewContext} from '/src/components/chat/message-preview/context';
import {SessionContext} from '/src/features/auth/session-context';
import {ThemeProvider} from '/src/components/theme/theme-provider';
import {initializeI18n} from '/src/i18n';
import '/src/index.css';
const step=(toolCallId,state='output-available',name='read_file')=>({type:'data-tool-summary',data:{toolCallId,state,name,category:'read',displayDescription:toolCallId+'.txt',revision:'v1'}});
const longToolName='mcp__workspace__inspect_cross_project_dependency_and_permission_graph__'.repeat(3);
const user={id:'turn',role:'user',parts:[{type:'text',text:'请分析并展示执行结果'}]};
const image={type:'tool-image_gen',toolCallId:'image',forceRender:true,displayDescription:'绘制示例',revision:'v1',category:'generate',state:'output-available',input:{},output:{file_path:'generated.png',content:[{type:'image',mimeType:'image/png',url:'data:image/png;base64,${png}'}]}};
const speech={type:'tool-speech',toolCallId:'speech',forceRender:true,state:'output-available',input:{input:'我们先回顾昨天讨论的内容，再确认本周的三个优先事项。会议结束前，请大家一起核对负责人和交付时间。'},output:{file_path:'speech.wav',duration:1,sample_rate:24000}};
const ask={type:'tool-ask_user',toolCallId:'ask',forceRender:true,state:'output-available',input:{question:'你选择哪个方案？',options:[{label:'方案 A'},{label:'方案 B'}],selectionMode:'single_select'},output:'方案 A'};
const panel={type:'tool-intelligent_ui',toolCallId:'panel',forceRender:true,state:'output-available',input:{html:'<p>交互面板内容</p>',title:'结果面板',waitForResponse:false},output:{ok:true}};
window.snapshot={thread:{id:'thread',title:'Fixture',status:'running',projectId:null,queue:[],queueCount:0},activeMessageId:'assistant',activeTurnId:'turn',thinking:true,canContinue:false,turns:[{id:'turn',user,assistant:{id:'assistant',role:'assistant',parts:[{type:'text',text:'正在分析第一部分',state:'streaming'},step('first','input-available'),step('other'),step('long','output-available',longToolName),{type:'text',text:'第一部分已完成'},image,step('second','output-error'),{type:'text',text:'分析结束'},speech,ask,panel,{type:'text',text:'继续核对'}]},toolCount:24,assetRevision:'media',revision:'initial'}],toolInteractions:[],history:{cursor:null,hasMore:false}};
window.snapshot.turns.unshift({id:'history-turn',cursor:'old-cursor',user:{id:'history-user',role:'user',parts:[{type:'text',text:'历史问题'}]},assistant:{id:'history-assistant',role:'assistant',parts:[{type:'text',text:'历史回复'},step('history-tools'),{type:'reasoning',state:'streaming',text:'历史残留思考'}]},toolCount:1,assetRevision:'',revision:'history'});
window.calls=[];
chatApi.toolDetail=async(threadId,turnId,id,cursor,signal)=>{
 window.calls.push([threadId,turnId,id,cursor]);
 if(window.failNext){window.failNext=false;throw new Error('Fixture failure');}
 const call=window.snapshot.turns.find(turn=>turn.id===turnId).assistant.parts.find(part=>part.data?.toolCallId===id).data;
 if(window.holdNext){
   window.holdNext=false;
   await new Promise(resolve=>{ window.releaseDetail=resolve; });
 }
 const delay=window.delayNext??20; window.delayNext=0;
 await new Promise(resolve=>setTimeout(resolve,delay));
 return {type:'tool-read_file',toolCallId:id,state:call.state,input:{path:id+'.txt'},output:'Result '+id+' '+call.revision};
};
window.update=(id,revision,state='output-available')=>{
 window.snapshot={...window.snapshot,turns:window.snapshot.turns.map(turn=>({...turn,revision:turn.revision+'x',assistant:{...turn.assistant,parts:turn.assistant.parts.map(part=>part.data?.toolCallId===id?{...part,data:{...part.data,revision,state}}:part)}}))};
 window.source.dispatchEvent(new MessageEvent('update',{data:JSON.stringify({...window.snapshot,history:undefined})}));
};
function App(){
 const chat=useThreadChat('thread',undefined,{receiveSpeech:false});
 const preview=useMessagePreviewController(chat.messages,'thread');
 return <main style={{maxWidth:760,margin:'24px auto',padding:16}}>
 <MessagePreviewContext.Provider value={preview.open}>
 <ChatTurns turns={chat.turns} threadId="thread" running={isThreadActive(chat.thread?.status)} thinking={chat.thinking} activeTurnId={chat.activeTurnId} activeMessageId={chat.activeMessageId} toolInteractions={chat.toolInteractions} onToolResponse={chat.respondToTool} disabled={false}/>
 </MessagePreviewContext.Provider>
 {preview.selection && <aside><ChatMessagePreview key={JSON.stringify(preview.selection)} selection={preview.selection} threadId="thread" part={preview.part} onClose={preview.close}/></aside>}
 </main>;
}
await initializeI18n();
createRoot(document.getElementById('root')).render(<SessionContext.Provider value={{data:{session:{id:'fixture-session'},user:{id:'fixture-user'}}}}><ThemeProvider><App/></ThemeProvider></SessionContext.Provider>);
`);
  vite = await createServer({
    root: webRoot, configFile: false, envFile: false,
    cacheDir: path.join(fixture, 'node_modules/.vite'),
    resolve: { alias: {
      '@/components/realtime/event-source': path.join(fixture, 'transport.ts'),
      '@': path.join(webRoot, 'src'),
    } },
    plugins: [react(), tailwindcss(), {
      name: 'tool-chain-test',
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (req.url?.startsWith('/api/threads/thread/files/raw?')) {
            const wav = Buffer.alloc(44 + 48000);
            wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVE',8);wav.write('fmt ',12);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(24000,24);wav.writeUInt32LE(48000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(48000,40);
            res.setHeader('Content-Type', 'audio/wav');
            res.setHeader('Accept-Ranges', 'bytes');
            const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
            if (range) {
              const start = Number(range[1]);
              const end = range[2] ? Number(range[2]) : wav.length - 1;
              res.writeHead(206, {'Content-Range':`bytes ${start}-${end}/${wav.length}`, 'Content-Length':end-start+1});
              res.end(wav.subarray(start, end+1));
            } else res.end(wav);
            return;
          }
          if (req.url?.split('?')[0] !== '/') return next();
          res.setHeader('Content-Type', 'text/html');
          res.end(await server.transformIndexHtml('/', '<!doctype html><html><body><div id="root"></div><script type="module" src="/' + path.relative(webRoot, path.join(fixture, 'entry.tsx')) + '"></script></body></html>'));
        });
      },
    }],
    server: { host: '127.0.0.1', port: 0 },
  });
  await vite.listen();
  browser = await playwright.chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
  const page = await browser.newPage({ viewport: { width: 1100, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(15000);
  await page.goto('http://127.0.0.1:'+vite.httpServer.address().port);
  const first=page.locator('[data-chat-tool-chain="first"]');
  const second=page.locator('[data-chat-tool-chain="image"]');
  await first.waitFor();
  await page.getByText('正在分析第一部分',{exact:true}).waitFor();
  await page.getByRole('img',{name:'generated.png',exact:true}).waitFor();
  await page.locator('audio').waitFor({state:'attached'});
  const speechCard = page.getByRole('region', {name:'语音生成',exact:true});
  const transcript = speechCard.getByText('我们先回顾昨天讨论的内容，再确认本周的三个优先事项。会议结束前，请大家一起核对负责人和交付时间。', {exact:true});
  assert.ok(await transcript.isVisible());
  assert.ok((await speechCard.boundingBox()).height <= 80);
  await speechCard.getByRole('button', {name:'查看详情'}).click();
  assert.ok(await transcript.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientHeight > 32));
  await speechCard.getByRole('button', {name:'收起详情'}).click();
  await page.setViewportSize({width:320,height:740});
  const controls = speechCard.locator('[data-slot="audio-player"]');
  assert.ok(await controls.evaluate(el => el.scrollWidth <= el.clientWidth));
  const seek = speechCard.getByRole('slider');
  assert.ok((await seek.boundingBox()).width >= 32);
  await page.waitForFunction(() => document.querySelector('audio')?.seekable.length > 0);
  await seek.click();
  await page.waitForFunction(() => document.querySelector('audio')?.currentTime > 0.2);
  await page.setViewportSize({width:1100,height:1000});
  await speechCard.locator('media-play-button').click();
  await page.waitForFunction(() => document.querySelector('audio')?.paused === false);
  await page.getByText('你选择哪个方案？',{exact:true}).waitFor();
  await page.locator('iframe[title="结果面板"]').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.calls),[]);
  const thinking = page.getByRole('status').filter({ has: page.getByText('正在思考…', { exact: true }) });
  await thinking.waitFor();
  const thinkingEmoji = thinking.locator('[aria-hidden="true"]').filter({ hasText: '🤔' });
  const emojiAnimations = () => thinkingEmoji.evaluate(node => node.getAnimations().map(animation => animation.animationName));
  assert.equal(await thinking.count(), 1, 'only the active turn shows a thinking indicator');
  assert.equal(await thinking.evaluate(node =>
    !!node.closest('[data-chat-message-content]') &&
    !node.closest('[data-chat-tool-chain], button') &&
    !node.querySelector('button'),
  ), true, 'the message body shows an icon and plain status text');
  assert.deepEqual(await emojiAnimations(), [], 'reduced motion keeps the emoji still');
  assert.equal(await page.getByText('历史残留思考', { exact: true }).count(), 0);
  assert.equal(await page.getByText('思考过程', { exact: true }).count(), 0);
  const setTask = async status => page.evaluate(status => {
    window.source.dispatchEvent(new MessageEvent('update', {data: JSON.stringify({
      ...window.snapshot, history: undefined, turns: [],
      backgroundTasks: status ? [{id:'task', toolCallId:'other', toolName:'read_file', status, displayDescription:'other.txt'}] : [],
    })}));
  },status);
  const firstToggle=first.locator('button[aria-expanded]').first();
  assert.match(await firstToggle.innerText(),/运行中/);
  await firstToggle.click();
  const item = id => page.locator('[data-chat-tool="'+id+'"]');
  await item('first').waitFor();
  assert.equal(await item('first').getAttribute('data-category'),'read');
  assert.match(await item('first').innerText(),/first.txt/);
  await setTask('running');
  await item('other').getByText('执行中').waitFor();
  await setTask('failed');
  await item('other').getByText('失败').waitFor();
  await setTask(null);
  await item('other').getByText('已完成').waitFor();
  await second.locator('button[aria-expanded]').click();
  await item('second').waitFor();
  assert.match(await item('second').innerText(),/失败/);
  assert.match(await item('image').innerText(),/绘制示例/);
  await page.setViewportSize({width:320,height:740});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.ok(await item('long').evaluate(button=>button.getBoundingClientRect().right<=innerWidth));
  if(process.env.PREVIEW_SCREENSHOT) await first.screenshot({path:process.env.PREVIEW_SCREENSHOT});
  await page.setViewportSize({width:1100,height:1000});
  assert.deepEqual(await page.evaluate(()=>window.calls),[]);
  await item('first').click();
  await page.locator('aside').getByText(/Result first v1/).first().waitFor();
  assert.deepEqual(await page.evaluate(()=>window.calls.map(call=>call[2])),['first']);
  await page.evaluate(()=>window.update('other','changed'));
  const preview = page.locator('aside');
  const raw = preview.getByRole('button', {name:'原始消息'});
  await raw.click();
  const originalBody = await preview.locator('h3').first().elementHandle();
  await page.evaluate(()=>{
    window.holdNext=true;
    window.update('first','v2');
  });
  await item('first').getByText('已完成').waitFor();
  await page.waitForFunction(()=>!!window.releaseDetail);
  assert.equal(await originalBody.evaluate(el=>el.isConnected),true,'refreshing the current call must not unmount its preview');
  assert.equal(await preview.getByText('加载中…').count(),0);
  assert.ok(await preview.getByText(/Result first v1/).first().isVisible());
  await page.evaluate(()=>window.releaseDetail());
  await preview.getByText(/Result first v2/).first().waitFor();
  assert.equal(await originalBody.evaluate(el=>el.isConnected),true);
  assert.equal(await raw.getAttribute('aria-expanded'),'true');
  await raw.click();
  assert.deepEqual(await page.evaluate(()=>window.calls.map(call=>call[2])),['first','first']);
  await page.evaluate(()=>{window.failNext=true;});
  await item('other').click();
  await preview.getByRole('alert').waitFor();
  assert.doesNotMatch(await preview.innerText(),/Result first/);
  await page.locator('aside [role="alert"] button').click();
  await page.locator('aside').getByText(/Result other changed/).first().waitFor();
  await page.evaluate(()=>{window.delayNext=400;});
  await item('first').click();
  await item('other').click();
  await page.locator('aside').getByText(/Result other changed/).first().waitFor();
  await page.waitForTimeout(450);
  assert.doesNotMatch(await page.locator('aside').innerText(),/Result first/);
  await page.locator('[data-chat-tool-chain="history-tools"] button[aria-expanded]').click();
  await item('history-tools').click();
  await page.locator('aside').getByText(/Result history-tools/).first().waitFor();
  assert.deepEqual(await page.evaluate(()=>window.calls.at(-1)),['thread','history-turn','history-tools','old-cursor']);
  await page.locator('aside header button').click();
  await firstToggle.click();
  await page.evaluate(()=>window.update('first','v3','output-error'));
  await firstToggle.getByText(/失败/).waitFor();
  assert.equal(await page.evaluate(()=>window.calls.length),7);
  await page.evaluate(()=>{
    const next={id:'next-turn',user:{id:'next-user',role:'user',parts:[{type:'text',text:'继续新的问题'}]},assistant:{id:'next-assistant',role:'assistant',parts:[{type:'text',text:'新的回复正在加载',state:'streaming'}]},toolCount:0,assetRevision:'',revision:'next'};
    window.snapshot={...window.snapshot,activeTurnId:next.id,activeMessageId:'next-assistant',thinking:false,turns:[...window.snapshot.turns,next]};
    window.source.dispatchEvent(new MessageEvent('update',{data:JSON.stringify({...window.snapshot,history:undefined})}));
  });
  await page.getByText('新的回复正在加载',{exact:true}).waitFor();
  await thinking.waitFor({state:'detached'});
  assert.equal(await item('second').count(),1,'expanded timeline remains available');

  const updatePhase = async (parts, thinking = false, status = 'running') => {
    await page.evaluate(({ parts, thinking, status }) => {
      const current = window.snapshot;
      const assistant = parts.length ? { id: 'next-assistant', role: 'assistant', parts } : null;
      const turns = current.turns.map(turn => turn.id === 'next-turn'
        ? { ...turn, revision: turn.revision + 'x', assistant }
        : turn);
      window.snapshot = { ...current, thread: { ...current.thread, status }, thinking, turns };
      window.source.dispatchEvent(new MessageEvent('update', {
        data: JSON.stringify({ ...window.snapshot, history: undefined }),
      }));
    }, { parts, thinking, status });
  };
  await updatePhase([], true);
  await thinking.waitFor();
  assert.equal(await thinking.evaluate(node => node.closest('[data-chat-turn]').dataset.chatTurn), 'next-turn');
  await updatePhase([]);
  await thinking.waitFor({ state: 'detached' });

  const runningTool = {
    type: 'data-tool-summary',
    data: {toolCallId:'next-tool',name:'read_file',revision:'v1',displayDescription:'file.txt',category:'read',state:'input-available'},
  };
  await updatePhase([], true);
  await thinking.waitFor();
  await updatePhase([runningTool]);
  await page.locator('[data-chat-tool-chain="next-tool"] [role="status"]').waitFor();
  await thinking.waitFor({ state: 'detached' });

  await updatePhase([runningTool], true);
  await thinking.waitFor();
  await updatePhase([runningTool, { type: 'text', state: 'streaming', text: '新回复正文' }]);
  await page.getByText('新回复正文', { exact: true }).waitFor();
  await thinking.waitFor({ state: 'detached' });

  await updatePhase([], true);
  await thinking.waitFor();
  await page.evaluate(() => window.source.onerror());
  await thinking.waitFor({ state: 'detached' });
  await updatePhase([], true);
  await thinking.waitFor();
  await updatePhase([], true, 'canceled');
  await thinking.waitFor({ state: 'detached' });

  assert.deepEqual(errors,[]);
});
