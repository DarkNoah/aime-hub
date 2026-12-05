// Run with node --import tsx --test scripts/quant-bars-stream-browser.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { BarFeed } from '../plugins/vibe-quant/server/bar-stream.ts';
import { marketViewRoutes } from '../plugins/vibe-quant/server/market-view.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const quant = createRequire(
  new URL('../plugins/vibe-quant/package.json', import.meta.url),
);
const { build } = quant('esbuild');
const { chromium } = quant('playwright-core');
const { Hono } = quant('hono');
const { serve } = createRequire(
  new URL('../apps/server/package.json', import.meta.url),
)('@hono/node-server');

test(
  'live chart receives native SSE before persistence and resnapshots after returning from history or a disconnect',
  { timeout: 60000 },
  async (t) => {
    const symbol = 'BINANCE.BTCUSDT';
    const bar = (time, close) => ({
      symbol,
      time,
      open: close,
      high: close,
      low: close,
      close,
      volume: 1,
      duration: 60,
    });
    let saved = [bar(60, 1)],
      pending = [],
      httpReads = 0;
    const collector = {
      collecting: true,
      barFeed: new BarFeed(),
      pendingBars: () => pending,
    };
    const market = marketViewRoutes(() => ({
      config: { engine: 'tqsdk', binanceEnabled: true },
      state: { viewInstrument: async () => ({ symbol }) },
      store: {
        bars: async (
          _engine,
          _symbol,
          _duration,
          { before = Infinity, limit = 1000 },
        ) => saved.filter((bar) => bar.time < before).slice(-limit),
        barsAround: async () => ({ bars: [bar(60, 1)], targetTime: 60 }),
      },
      collectorFor: () => collector,
    }));
    const bundle = await build({
      stdin: {
        contents: `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {useMarketBars} from '../../plugins/vibe-quant/web/use-market-bars';
    function Chart(){
      const view = useMarketBars({pluginId:'vibe-quant',symbol:'BINANCE.BTCUSDT',duration:60,intraday:false,identity:'BTC:60',retry:0});
      return React.createElement('main',null,
        React.createElement('output',null,view.bars.map(b=>b.close).join(',')),
        React.createElement('button',{onClick:()=>view.navigate(60)},'history'),
        React.createElement('button',{onClick:()=>view.navigate(null)},'live'));
    }
    createRoot(document.getElementById('root')).render(React.createElement(Chart));
  `,
        resolveDir: root + 'apps/web',
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const app = new Hono();
    app.get('/', (c) =>
      c.html('<div id="root"></div><script src="/entry.js"></script>'),
    );
    app.get(
      '/entry.js',
      (c) =>
        new Response(bundle.outputFiles[0].text, {
          headers: { 'Content-Type': 'application/javascript' },
        }),
    );
    app.use('/api/plugins/vibe-quant/bars', async (_c, next) => {
      httpReads++;
      await next();
    });
    app.route('/api/plugins/vibe-quant', market);
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    t.after(() => {
      collector.barFeed.close();
      server.closeAllConnections();
      server.close();
    });
    await once(server, 'listening');
    const browser = await chromium.launch({
      executablePath:
        process.env.CHROME_BIN ??
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      headless: true,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('http://127.0.0.1:' + server.address().port);
    const displayed = (expected) =>
      page.waitForFunction(
        (v) => document.querySelector('output')?.textContent === v,
        expected,
      );
    await displayed('1');
    pending = [bar(60, 2), bar(120, 3)];
    collector.barFeed.publish(pending);
    await displayed('2,3');
    assert.equal(httpReads, 0);
    await page.getByText('history', { exact: true }).click();
    await displayed('1');
    pending = [bar(60, 2), bar(120, 5)];
    collector.barFeed.publish(pending);
    assert.equal(await page.locator('output').textContent(), '1');
    await page.getByText('live', { exact: true }).click();
    await displayed('2,5');
    const before = httpReads;
    saved = [bar(60, 2), bar(120, 5), bar(180, 6)];
    pending = [];
    collector.collecting = false;
    collector.barFeed.close();
    await displayed('2,5,6');
    assert.ok(httpReads > before);
    collector.collecting = true;
    pending = [bar(180, 7)];
    await displayed('2,5,7');
    pending = [bar(180, 8)];
    collector.barFeed.publish(pending);
    await displayed('2,5,8');
    assert.deepEqual(errors, []);
  },
);
