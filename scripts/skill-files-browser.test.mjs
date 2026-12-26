/** Real Skill API and production UI against an isolated temporary package. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  writeFile,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { createApp } from '../apps/server/src/app.ts';
import { SkillService } from '../apps/server/src/modules/skills/service.ts';
import { filePreviewAssets } from '../apps/web/build/file-preview-assets.ts';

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
const manifest = (description) =>
  `---\nname: research\ndescription: ${description}\n---\n# Research\n\nPackage instructions.\n`;

test(
  'skill editor browses, previews, preserves drafts, saves, detects conflicts and adapts to mobile',
  { timeout: 180000 },
  async (t) => {
    const fixture = await mkdtemp(path.join(webRoot, '.skill-files-browser-'));
    const workspace = await realpath(
      await mkdtemp(path.join(tmpdir(), 'skill-files-browser-')),
    );
    const service = new SkillService(workspace);
    const root = path.join(
      service.forUser('admin').root,
      'owner/repo/research',
    );
    let vite, browser, app;
    const requests = [];
    t.after(async () => {
      await browser
        ?.contexts()[0]
        ?.pages()[0]
        ?.screenshot({ path: '/tmp/skill-files-last.png' })
        .catch(() => {});
      await browser?.close();
      await vite?.close();
      await service.dispose();
      await rm(fixture, { recursive: true, force: true });
      await rm(workspace, { recursive: true, force: true });
    });
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await writeFile(
      path.join(root, 'SKILL.md'),
      manifest('Original description'),
    );
    await writeFile(path.join(root, 'scripts/run.py'), 'print("original")\n');
    await writeFile(path.join(root, 'sample.bin'), Buffer.from([0, 255, 1]));
    const { PDFDocument } = serverRequire('pdf-lib');
    const pdf = await PDFDocument.create();
    for (const text of ['Page one', 'Page two']) {
      pdf.addPage([400, 500]).drawText(text, { x: 30, y: 440 });
    }
    await writeFile(path.join(root, 'report.PDF'), await pdf.save());
    await writeFile(
      path.join(root, 'orders.CSV'),
      '\uFEFFId,Name,Note,Amount,Status\r\n001,"Lee, Jo","a""b",12,Open\r\n' +
        Array.from(
          { length: 50 },
          (_, i) => `${i + 2},Item ${i + 2},,4,Closed`,
        ).join('\r\n'),
    );
    await writeFile(
      path.join(root, 'image.png'),
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    await writeFile(
      path.join(fixture, 'entry.tsx'),
      `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {createRootRoute,createRouter,RouterProvider} from '@tanstack/react-router';
import {Toaster} from 'sonner';
import {SkillsManager} from '/src/components/skills/manager';
import {ThemeProvider} from '/src/components/theme/theme-provider';
import {initializeI18n} from '/src/i18n';
import '/src/index.css';
const route=createRootRoute({component:()=> <ThemeProvider><main style={{padding:24}}><SkillsManager scope="personal"/></main><Toaster/></ThemeProvider>});
const router=createRouter({routeTree:route});
await initializeI18n();
createRoot(document.getElementById('root')).render(<React.StrictMode><RouterProvider router={router}/></React.StrictMode>);
`,
    );
    vite = await createServer({
      root: webRoot,
      configFile: false,
      envFile: false,
      cacheDir: path.join(fixture, 'node_modules/.vite'),
      resolve: {
        alias: { '@': path.join(webRoot, 'src') },
        dedupe: ['react', 'react-dom'],
      },
      optimizeDeps: { exclude: ['@tldraw/assets'] },
      plugins: [
        react(),
        tailwindcss(),
        filePreviewAssets(),
        {
          name: 'skill-files-browser-fixture',
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              if (req.url?.startsWith('/api/')) {
                requests.push(req.url.split('?')[0]);
                const chunks = [];
                for await (const chunk of req) chunks.push(chunk);
                const body = Buffer.concat(chunks);
                const response = await app.request(
                  new Request(new URL(req.url, `http://${req.headers.host}`), {
                    method: req.method,
                    headers: req.headers,
                    ...(body.length ? { body } : {}),
                  }),
                );
                res.statusCode = response.status;
                response.headers.forEach((value, key) =>
                  res.setHeader(key, value),
                );
                res.end(Buffer.from(await response.arrayBuffer()));
                return;
              }
              if (req.url !== '/') return next();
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
    const origin = vite.resolvedUrls.local[0].replace(/\/$/, '');
    app = createApp(
      {
        api: {
          getSession: async () => ({
            user: { id: 'admin', role: 'admin' },
            session: { id: 'fixture' },
          }),
        },
      },
      undefined,
      undefined,
      { service, webOrigin: origin },
    );
    browser = await playwright.chromium.launch({
      headless: true,
      executablePath:
        process.env.CHROME_PATH ||
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
      locale: 'en-US',
      reducedMotion: 'reduce',
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(origin);
    const editButton = page.getByRole('button', {
      name: 'Edit skill research',
      exact: true,
    });
    const group = page.getByRole('button', {
      name: 'View skills in owner/repo',
      exact: true,
    });
    await group.waitFor();
    assert.equal(await editButton.count(), 0);
    await group.press('Enter');
    await editButton.waitFor();
    const listRequests = () =>
      requests.filter((url) => url === '/api/rpc/personalSkills/list').length;
    const beforeListRequests = listRequests();
    await editButton.click();
    const dialog = page.getByRole('dialog', { name: 'research', exact: true });
    await dialog
      .getByRole('treeitem', { name: 'SKILL.md', exact: true })
      .waitFor();
    await dialog.getByRole('tab', { name: 'Edit', exact: true }).click();
    const editor = dialog.getByRole('textbox', { name: 'Edit file contents' });
    await editor.fill(manifest('Updated in the editor'));
    await dialog
      .getByRole('treeitem', { name: 'scripts', exact: true })
      .press('ArrowRight');
    await dialog.getByRole('treeitem', { name: 'run.py', exact: true }).click();
    await dialog
      .getByRole('button', { name: 'Edit file', exact: true })
      .click();
    await editor.fill('print("edited script")\n');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('File contents saved.', { exact: true }).waitFor();
    assert.equal(
      await readFile(path.join(root, 'scripts/run.py'), 'utf8'),
      'print("edited script")\n',
    );
    await dialog
      .getByRole('treeitem', { name: 'SKILL.md', exact: true })
      .click();
    assert.equal(await editor.inputValue(), manifest('Updated in the editor'));
    await editor.press('ControlOrMeta+s');
    await dialog
      .getByRole('button', { name: 'Save', exact: true })
      .waitFor({ state: 'visible' });
    await page.waitForFunction(() =>
      [...document.querySelectorAll('button')].some(
        (el) => el.textContent.trim() === 'Save' && el.disabled,
      ),
    );
    assert.equal(
      await readFile(path.join(root, 'SKILL.md'), 'utf8'),
      manifest('Updated in the editor'),
    );
    assert.equal(
      listRequests(),
      beforeListRequests,
      'saving must not refetch/reset the whole skill catalog',
    );
    await editor.fill(manifest('Unsaved draft'));
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page
      .getByRole('button', { name: 'Keep editing', exact: true })
      .click();
    assert.equal(await editor.inputValue(), manifest('Unsaved draft'));
    await writeFile(path.join(root, 'SKILL.md'), manifest('External update'));
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    assert.equal(
      await readFile(path.join(root, 'SKILL.md'), 'utf8'),
      manifest('External update'),
    );
    assert.equal(await editor.inputValue(), manifest('Unsaved draft'));
    await page.screenshot({ path: '/tmp/skill-files-desktop.png' });
    await dialog
      .getByRole('treeitem', { name: 'image.png', exact: true })
      .click();
    await dialog.locator('img').waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('[role=dialog] img')].some(
        (img) => img.complete && img.naturalWidth > 0,
      ),
    );
    await dialog
      .getByRole('treeitem', { name: 'sample.bin', exact: true })
      .click();
    await dialog
      .getByText(
        'This file type has no inline preview. Download it to open locally.',
      )
      .waitFor();
    const button = (name) => dialog.getByRole('button', { name, exact: true });
    const openFile = (name) =>
      dialog.getByRole('treeitem', { name, exact: true }).click();
    await openFile('report.PDF');
    await dialog.getByText('Page one', { exact: true }).waitFor();
    const canvas = dialog.locator('canvas');
    await canvas.waitFor();
    assert.ok(
      page
        .workers()
        .some((worker) => worker.url().endsWith('/pdf.worker.min.js')),
    );
    const { width } = await canvas.boundingBox();
    assert.ok(width > 0);
    await button('Next page').click();
    await dialog.getByText('Page two', { exact: true }).waitFor();
    assert.equal(await button('Next page').isDisabled(), true);
    await button('Zoom in').click();
    await page.waitForFunction(
      (w) => document.querySelector('[role=dialog] canvas')?.clientWidth > w,
      width,
    );
    await button('Fit width').click();
    await page.waitForFunction(
      (w) => document.querySelector('[role=dialog] canvas')?.clientWidth === w,
      width,
    );

    await page.setViewportSize({ width: 390, height: 844 });
    const openMobileFile = async (name) => {
      await button('Open file tree').click();
      const tree = page.getByRole('dialog', { name: 'Package files' });
      await tree.getByRole('treeitem', { name, exact: true }).click();
      await tree.waitFor({ state: 'hidden' });
    };
    await button('Open file tree').waitFor();
    assert.equal(await page.getByRole('tree').count(), 0);
    await dialog.getByText('Page one', { exact: true }).waitFor();
    await canvas.waitFor();
    assert.ok((await canvas.boundingBox()).width <= 390);
    await openMobileFile('orders.CSV');
    const table = dialog.getByRole('table', {
      name: 'CSV preview of orders.CSV',
    });
    await table
      .getByRole('columnheader', { name: 'Id', exact: true })
      .waitFor();
    assert.deepEqual(
      await table.locator('tbody tr').first().locator('td').allTextContents(),
      ['001', 'Lee, Jo', 'a"b', '12', 'Open'],
    );
    assert.equal(
      await dialog.evaluate((el) => el.scrollWidth > el.clientWidth),
      false,
    );
    assert.ok(
      await table.evaluate((element) => {
        const viewport = element.closest('[data-slot="scroll-area-viewport"]');
        viewport.scrollTo({ top: 300, left: 120 });
        return viewport.scrollTop > 0 && viewport.scrollLeft > 0;
      }),
    );
    await button('Next page').click();
    await table.getByRole('cell', { name: 'Item 51' }).waitFor();
    assert.equal(await table.locator('tbody tr').count(), 1);
    await dialog.getByRole('tab', { name: 'Source' }).click();
    await dialog.getByText('Id,Name,Note,Amount,Status').waitFor();
    await dialog.getByRole('tab', { name: 'Edit' }).click();
    await editor.fill('Name,Note\nTest,"中文, CSV"');
    await dialog.getByRole('tab', { name: 'Table' }).click();
    await table.getByRole('cell', { name: '中文, CSV' }).waitFor();
    await button('Save').click();
    await page.waitForFunction(() =>
      [...document.querySelectorAll('button')].some(
        (el) => el.textContent.trim() === 'Save' && el.disabled,
      ),
    );
    assert.equal(
      await readFile(path.join(root, 'orders.CSV'), 'utf8'),
      'Name,Note\r\nTest,"中文, CSV"',
    );
    await openMobileFile('SKILL.md');
    await editor.waitFor();
    await page.screenshot({ path: '/tmp/skill-files-mobile.png' });
    const bounds = await dialog.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 391);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
    );
    assert.equal(
      await dialog.evaluate((el) => el.scrollWidth > el.clientWidth),
      false,
    );
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await page
      .getByRole('button', { name: 'Discard changes', exact: true })
      .click();
    await dialog.waitFor({ state: 'hidden' });
    await page
      .getByRole('dialog', { name: 'owner/repo' })
      .getByText('External update', { exact: true })
      .waitFor();
    await page.keyboard.press('Escape');
    await group.waitFor();
    assert.equal(await editButton.count(), 0);
    assert.deepEqual(errors, []);
  },
);
