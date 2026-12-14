/** Exercise the actual market page and positions polling with isolated API fixtures. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const webRoot = path.join(root, 'apps/web');
const webRequire = createRequire(path.join(webRoot, 'package.json'));
const serverRequire = createRequire(
  path.join(root, 'apps/server/package.json'),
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
const start = Date.parse('2026-10-29T09:30:00+08:00') / 1000;
const paperGroups = {
  owner: 'market-reader',
  groups: [
    {
      id: 'paper-group',
      name: '模拟账户',
      settings: {
        initialCapital: 1000000,
        entryFee: { mode: 'fixed', value: 0 },
        exitFee: { mode: 'fixed', value: 0 },
        slippageTicks: 0,
      },
    },
  ],
};
const { paperTradeRecords } = await tsImport(
  '../plugins/vibe-quant/server/paper-trading/records.ts',
  import.meta.url,
);
function paperPage(fills = [], page = 1) {
  const { records, ledger } = paperTradeRecords(fills);
  return {
    ledger,
    page,
    pages: Math.max(1, Math.ceil(records.length / 20)),
    total: records.length,
    confirmedOrderId: null,
    records: records.reverse().slice((page - 1) * 20, page * 20),
  };
}
const watchlist = ['CFFEX.IM2611', 'SSE.000852'].map((symbol, index) => ({
  symbol,
  name: index ? '中证1000' : '中证1000期货',
  kind: index ? 'index' : 'future',
  priceTick: 0.2,
  enabled: true,
}));
const monitors = ['突破策略', '趋势跟随策略'].map((name, index) => ({
  id: `m${index}`,
  strategy_id: `s${index}`,
  strategy_name: name,
  engine: 'tqsdk',
  version_number: index + 1,
  enabled: !index,
  notifications_enabled: !index,
  status: index ? 'paused' : 'running',
  config: {
    symbol: watchlist[index].symbol,
    display_symbol: watchlist[0].symbol,
    duration: 60,
    execution_model: index ? 'points' : 'actual_contract',
  },
  through: start + 600,
  replaying: false,
}));
monitors.push({
  ...monitors[0],
  id: 'm2',
  strategy_id: 's2',
  strategy_name: '均值回归策略',
  config: {
    ...monitors[0].config,
    symbol: 'SHFE.rb2701',
    display_symbol: 'SHFE.rb2701',
  },
  status: 'error',
  notifications_enabled: false,
  message: '行情数据暂不可用',
  through: null,
});
const trade = (index, open = false) => ({
  id: `t${index}`,
  status: open ? 'open' : 'closed',
  symbol: watchlist[index % 2].symbol,
  side: index % 2 ? 'short' : 'long',
  quantity: 1,
  entry_time: start - index * 60,
  entry_price: 7000.2,
  exit_time: open ? null : start + 120,
  exit_price: open ? null : 7045.2,
  net_pnl: open ? null : 45,
  unrealized_pnl: open ? 0 : undefined,
  mark_price: open ? 7000.2 : undefined,
  pnl_multiplier: index % 2 ? 1 : 200,
  fees: 0,
  observed_until: start + 600,
  exit_reason: 'take_profit',
});
const closedPositions = Array.from({ length: 53 }, (_, index) => ({
  monitor_id: `m${index % 2}`,
  trade: {
    ...trade(index),
    ...(index === 0 && {
      symbol: 'CFFEX.MO2611-C-7000',
      chart_symbol: 'CFFEX.IM2611',
      entry_price: 100,
      exit_price: 110,
    }),
    exit_time:
      index < 51 ? start + 120 : Date.parse('2026-09-30T15:00:00+08:00') / 1000,
    net_pnl: [120, -45, 0][index % 3],
    ...(index === 2 && {
      exit_reason: 'stop_loss',
      exit_note: '移动止损保本',
      pnl_override: 0,
    }),
  },
}));
function monthlySummary(rows) {
  const groups = new Map();
  for (const row of rows) {
    const month = new Date((row.trade.exit_time + 8 * 60 * 60) * 1000)
      .toISOString()
      .slice(0, 7);
    const unit = row.monitor_id === 'm1' ? 'points' : 'currency';
    const key = `${month}:${unit}`;
    const summary = groups.get(key) ?? {
      month,
      unit,
      net_pnl: 0,
      gross_profit: 0,
      gross_loss: 0,
      winning_trades: 0,
      losing_trades: 0,
      breakeven_trades: 0,
    };
    const pnl = row.trade.net_pnl;
    summary.net_pnl += pnl;
    if (pnl > 0) {
      summary.gross_profit += pnl;
      summary.winning_trades++;
    } else if (pnl < 0) {
      summary.gross_loss += pnl;
      summary.losing_trades++;
    } else summary.breakeven_trades++;
    groups.set(key, summary);
  }
  return [...groups.values()];
}

async function marketBrowser(t) {
  const fixture = await mkdtemp(
    path.join(webRoot, '.quant-market-positions-test-'),
  );
  const artifacts = path.join(root, '.tmp/quant-market-positions');
  await mkdir(artifacts, { recursive: true });
  let vite, browser;
  t.after(async () => {
    await browser?.close();
    await vite?.close();
    await rm(fixture, { recursive: true, force: true });
  });
  await writeFile(
    path.join(fixture, 'index.html'),
    `<html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/${path.basename(fixture)}/entry.tsx"></script></body></html>`,
  );
  await writeFile(
    path.join(fixture, 'entry.tsx'),
    `
import React from 'react';import {createRoot} from 'react-dom/client';import '/src/index.css';
import {initializeI18n} from '/src/i18n';await initializeI18n();
import {App} from '/src/app';
import {ThemeProvider} from '/src/components/theme/theme-provider';
createRoot(document.getElementById('root')!).render(<ThemeProvider><App/></ThemeProvider>);`,
  );
  // Exercise the host route tree, session guard and plugin loader. The rest of
  // the application sidebar has its own network requests and browser tests.
  await writeFile(
    path.join(fixture, 'layout.tsx'),
    `
import React from 'react';import { Outlet } from '@tanstack/react-router';
export function AppLayout() { return <main className="p-4 sm:ml-56"><Outlet /></main> }`,
  );
  vite = await createServer({
    configFile: false,
    envFile: false,
    root: webRoot,
    cacheDir: path.join(artifacts, 'vite'),
    resolve: {
      alias: [
        {
          find: '@/layouts/app-layout',
          replacement: path.join(fixture, 'layout.tsx'),
        },
        { find: '@', replacement: path.join(webRoot, 'src') },
      ],
      dedupe: ['react', 'react-dom', '@tanstack/react-router'],
    },
    optimizeDeps: { entries: [path.join(fixture, 'index.html')] },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'market-test-entry',
        configureServer(server) {
          server.middlewares.use((req, _res, next) => {
            if (
              [
                '/p/vibe-quant',
                '/plugins/vibe-quant',
                '/vibe-quant',
                '/login',
              ].includes(
                new URL(req.url, 'http://localhost').pathname.replace(
                  /\/$/,
                  '',
                ),
              )
            )
              req.url = `/${path.basename(fixture)}/index.html`;
            next();
          });
        },
      },
    ],
    server: {
      watch: null,
      host: '127.0.0.1',
      port: 0,
      fs: { allow: [root] },
    },
  });
  await vite.listen();
  browser = await playwright.chromium.launch({
    headless: true,
    executablePath:
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
    locale: 'zh-CN',
    timezoneId: process.env.QUANT_TEST_TZ ?? 'UTC',
  });
  await page.route('**/api/auth/get-session**', (route) =>
    route.fulfill({
      json: {
        user: {
          id: 'market-reader',
          name: '行情用户',
          email: 'viewer@example.test',
          role: 'user',
        },
        session: {
          id: 'market-session',
          userId: 'market-reader',
          expiresAt: '2099-01-01T00:00:00Z',
        },
      },
    }),
  );
  await page.route('**/api/plugins', (route) =>
    route.fulfill({ json: [{ id: 'vibe-quant', enabled: true }] }),
  );
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => {
    errors.push(error.message);
    console.error(error.stack);
  });
  return {
    page,
    errors,
    artifacts,
    marketUrl: `http://127.0.0.1:${vite.httpServer.address().port}/p/vibe-quant/`,
  };
}

test(
  'market positions: trade history on another chart links MO fills back to IM',
  { timeout: 90000 },
  async (t) => {
    const { page, errors, marketUrl } = await marketBrowser(t);
    const monitor = {
      ...monitors[0],
      signals: [],
      overlay: { updated_at: null, levels: [] },
      config: {
        ...monitors[0].config,
        display_symbol: 'SSE.000852',
        duration: 300,
      },
    };
    await page.route('**/api/plugins/vibe-quant/**', async (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      let json = [];
      if (pathname.endsWith('/watchlist')) json = watchlist;
      if (pathname.endsWith('/snapshot'))
        json = {
          status: { engine: 'tqsdk', state: 'syncing' },
          engines: ['tqsdk'],
          quotes: [],
          orderBooks: [],
        };
      if (pathname.endsWith('/product-sync'))
        json = { options: [], matched: 0, ready: 0 };
      if (pathname.endsWith('/paper-trading/groups'))
        json = { owner: 'market-reader', groups: [] };
      if (pathname.endsWith('/monitors/positions'))
        json = {
          strategies: [],
          monitors: [monitor],
          open: [],
          history: [],
          monthly: [],
          next: null,
        };
      if (pathname.endsWith('/strategies/monitors')) json = [monitor];
      if (pathname.endsWith('/monitors/m0/history'))
        json = {
          monitor,
          trades: [closedPositions[0].trade],
          signals: [],
          next: null,
          signals_next: null,
          summary: {
            start,
            through: start + 600,
            open_trades: [],
            metrics: {},
            monthly_returns: [],
            yearly_returns: [],
          },
        };
      if (pathname.endsWith('/bars')) {
        const bars = [
          {
            symbol: searchParams.get('symbol'),
            duration: Number(searchParams.get('duration')),
            time: start,
            open: 7000,
            high: 7001,
            low: 6999,
            close: 7000,
            volume: 10,
          },
        ];
        json = searchParams.has('around') ? { bars, targetTime: start } : bars;
      }
      return route.fulfill({ json });
    });
    await page.goto(
      `${marketUrl}?symbol=SSE.000852&monitor=m1&time=${start}&duration=60`,
      { timeout: 60000 },
    );
    await page.getByRole('button', { name: '策略菜单' }).click();
    await page.getByLabel('突破策略 历史记录').click();
    const table = page.getByRole('table', { name: '历史入场离场记录' });
    await table.getByText('CFFEX.MO2611-C-7000').waitFor();
    assert.match(await table.innerText(), /2026-10-29 09:32:00/);
    await Promise.all([
      page.waitForResponse((r) => {
        const query = new URL(r.url()).searchParams;
        return (
          query.get('symbol') === 'CFFEX.IM2611' &&
          query.get('monitor') === 'm0' &&
          query.get('duration') === '300' &&
          query.get('around') === String(start)
        );
      }),
      table
        .getByRole('button', {
          name: /跳转到 CFFEX.IM2611 2026-10-29 09:30:00/,
        })
        .click(),
    ]);
    assert.deepEqual(errors, []);
  },
);

test(
  'market positions: strategy filters, monthly totals, pagination, polling and responsive layout',
  { timeout: 120000 },
  async (t) => {
    const { page, errors, artifacts, marketUrl } = await marketBrowser(t);
    let failed = false,
      empty = false,
      count = 6,
      queries = [],
      barQueries = [],
      lastPrice = 7010.2,
      positionsGate = null;
    const paperName = 'IM 临时策略';
    const liveFill = {
      id: 'fill-1',
      entryId: null,
      strategyName: paperName,
      symbol: 'CFFEX.MO2611-C-7000',
      kind: 'option',
      engine: 'tqsdk',
      quantity: 1,
      price: 100,
      entryPrice: 100,
      multiplier: 100,
      side: 'long',
      time: start,
      quoteTime: start,
    };
    const paperFills = [
      {
        ...liveFill,
        id: 'older-open',
        strategyName: '跨页持仓',
        price: 90,
        entryPrice: 90,
      },
      ...Array.from({ length: 20 }, (_, i) => {
        const entry = {
          ...liveFill,
          id: 'entry-' + i,
          strategyName: '历史策略',
        };
        return [
          entry,
          { ...entry, id: 'close-' + i, entryId: entry.id, price: 105 },
        ];
      }).flat(),
      liveFill,
    ];
    let missingMark = false;
    await page.route('**/api/plugins/vibe-quant/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/paper-trading/groups'))
        return route.fulfill({ json: paperGroups });
      if (url.pathname.endsWith('/paper-group/activity'))
        return route.fulfill({
          json: {
            latest: 'fill-1',
            strategies: [
              {
                id: 'script-1',
                threadId: 'paper-strategy-chat',
                name: paperName,
                signalSymbol: 'KQ.m@CFFEX.IM',
                status: 'active',
                description: '监听指数突破',
                startsAt: new Date(start * 1000).toISOString(),
              },
            ],
          },
        });
      if (url.pathname.endsWith('/groups/paper-group/records'))
        return route.fulfill({
          json: paperPage(paperFills, Number(url.searchParams.get('page'))),
        });
      if (url.pathname.endsWith('/groups/paper-group'))
        return route.fulfill({ json: paperFills });
      if (url.pathname.endsWith('/paper-trading/marks'))
        return route.fulfill({
          json: missingMark
            ? []
            : [{ symbol: liveFill.symbol, price: 110, time: start + 60 }],
        });
      if (url.pathname.endsWith('/monitors/positions')) {
        queries.push(url.search);
        if (failed)
          return route.fulfill({
            status: 503,
            json: { code: 'STRATEGY_SERVICE_UNAVAILABLE' },
          });
        const selected = url.searchParams.getAll('strategy');
        const scopedMonitors = empty
          ? []
          : monitors.filter(
              (monitor) =>
                !selected.length || selected.includes(monitor.strategy_id),
            );
        const monitorIds = new Set(scopedMonitors.map((monitor) => monitor.id));
        const scopedHistory = closedPositions.filter((row) =>
          monitorIds.has(row.monitor_id),
        );
        const offset = url.searchParams.has('before') ? 50 : 0;
        if (positionsGate) await positionsGate;
        return route.fulfill({
          json: {
            strategies: empty
              ? []
              : monitors.map((monitor) => ({
                  id: monitor.strategy_id,
                  name: monitor.strategy_name,
                })),
            monitors: scopedMonitors,
            open: Array.from({ length: count }, (_, index) => ({
              monitor_id: `m${index % 2}`,
              trade: trade(index, true),
            })).filter((row) => monitorIds.has(row.monitor_id)),
            history: scopedHistory.slice(offset, offset + 50),
            next: scopedHistory.length > offset + 50 ? 'older-cursor' : null,
            monthly: monthlySummary(scopedHistory),
          },
        });
      }
      if (url.pathname.endsWith('/watchlist'))
        return route.fulfill({ json: watchlist });
      if (url.pathname.endsWith('/product-sync'))
        return route.fulfill({ json: { options: [], matched: 0, ready: 0 } });
      if (url.pathname.endsWith('/snapshot'))
        return route.fulfill({
          json: {
            status: { engine: 'tqsdk', state: 'syncing' },
            engines: ['tqsdk'],
            quotes: watchlist.map((item) => ({
              symbol: item.symbol,
              last: lastPrice,
              time: start + 900,
            })),
            orderBooks: [],
          },
        });
      if (url.pathname.endsWith('/bars')) {
        barQueries.push(url.search);
        const bars = Array.from({ length: 120 }, (_, index) => ({
          symbol: url.searchParams.get('symbol'),
          duration: Number(url.searchParams.get('duration')),
          time: start - 60 * 60 + index * 60,
          open: 7000 + index,
          high: 7002 + index,
          low: 6998 + index,
          close: 7001 + index,
          volume: 1000,
        }));
        return route.fulfill({
          json: url.searchParams.has('around')
            ? { bars, targetTime: Number(url.searchParams.get('around')) }
            : bars,
        });
      }
      return route.fulfill({ json: [] });
    });
    await page.goto(
      `${marketUrl}?symbol=SHFE.rb2701&monitor=m2&time=${start}&duration=300`,
      { timeout: 60000, waitUntil: 'domcontentloaded' },
    );
    await page.waitForURL(
      (url) =>
        url.pathname === '/vibe-quant' &&
        url.searchParams.get('monitor') === 'm2',
    );
    const sidebar = page.getByRole('complementary', { name: '策略持仓与行情' });
    const list = sidebar.getByRole('list', { name: '持仓记录列表' });
    const current = list.getByRole('listitem').filter({ hasText: '持仓中' });
    const history = list.getByRole('listitem').filter({ hasText: '已平仓' });
    const strategies = sidebar.getByRole('list', { name: '已加载策略列表' });
    const filter = sidebar.getByRole('button', { name: '按策略筛选' });
    const monthly = sidebar.getByRole('region', { name: '月度盈亏汇总' });
    const monthPicker = monthly.getByRole('combobox', { name: '统计月份' });
    const scopeResponse = (ids) =>
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname.endsWith('/monitors/positions') &&
          !url.searchParams.has('before') &&
          url.searchParams.getAll('strategy').sort().join(',') ===
            [...ids].sort().join(',')
        );
      });
    const clearStrategyFilter = async () => {
      await filter.click();
      await Promise.all([
        scopeResponse([]),
        page.getByRole('menuitem', { name: '全部策略', exact: true }).click(),
      ]);
      await current.nth(5).waitFor();
    };
    await current.nth(5).waitFor();
    assert.match(await current.first().innerText(), /2026-10-29 09:30:00/);
    assert.match(await history.first().innerText(), /CFFEX.MO2611-C-7000/);
    assert.match(await history.first().innerText(), /2026-10-29 09:32:00/);
    assert.equal(
      await history.first().locator('time').first().getAttribute('datetime'),
      '2026-10-29T09:30:00.000+08:00',
    );
    await Promise.all([
      page.waitForResponse((response) => {
        const query = new URL(response.url()).searchParams;
        return (
          query.get('symbol') === 'CFFEX.IM2611' &&
          query.get('monitor') === 'm0' &&
          query.get('around') === String(start)
        );
      }),
      history
        .first()
        .getByRole('button', { name: /定位 CFFEX.IM2611 入场/ })
        .click(),
    ]);
    const entryMarker = page.locator(`[data-jump-time="${start}"]`);
    await entryMarker.waitFor();
    const flash = await entryMarker.evaluate((line) => {
      const effect = line.getAnimations()[0].effect;
      return {
        duration: effect.getComputedTiming().endTime,
        opacity: effect.getKeyframes().map((key) => Number(key.opacity)),
        pointerEvents: getComputedStyle(line).pointerEvents,
      };
    });
    assert.equal(flash.duration, 2000);
    assert.ok(flash.opacity[0] > flash.opacity[1]);
    assert.equal(flash.pointerEvents, 'none');
    await entryMarker.waitFor({ state: 'detached', timeout: 3000 });
    // Selecting the same entry again must locate and highlight it without a URL change.
    await history
      .first()
      .getByRole('button', { name: /定位 CFFEX.IM2611 入场/ })
      .click();
    await entryMarker.waitFor();
    await current
      .first()
      .getByText('浮动盈亏 +2,000 元', { exact: true })
      .waitFor();
    await current
      .nth(1)
      .getByText('浮动盈亏 -10 点', { exact: true })
      .waitFor();
    assert.ok(
      barQueries.some(
        (query) =>
          query.includes('symbol=SHFE.rb2701') &&
          query.includes('monitor=m2') &&
          query.includes(`around=${start}`),
      ),
      'notification deep link opens a symbol outside the watchlist',
    );
    await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().includes('symbol=SSE.000852') &&
          response.url().includes(`around=${start - 60}`),
      ),
      current
        .nth(1)
        .getByRole('button', { name: /定位 SSE.000852 入场/ })
        .click(),
    ]);
    await page.locator(`[data-jump-time="${start - 60}"]`).waitFor();
    assert.equal(await entryMarker.count(), 0);
    assert.ok(
      barQueries.some(
        (query) =>
          query.includes('symbol=SSE.000852') &&
          query.includes('monitor=m1') &&
          query.includes('duration=60') &&
          query.includes(`around=${start - 60}`),
      ),
    );
    await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().includes('symbol=CFFEX.IM2611') &&
          response.url().includes(`around=${start + 120}`),
      ),
      history
        .first()
        .getByRole('button', { name: /定位 CFFEX.IM2611 离场/ })
        .click(),
    ]);
    assert.equal(
      await current.getByText('CFFEX.IM2611', { exact: true }).count(),
      6,
    );
    assert.equal(
      await current.getByText('SSE.000852', { exact: true }).count(),
      3,
    );
    await history.nth(49).waitFor();
    const breakeven = history.filter({ hasText: '移动止损保本' });
    await breakeven.getByText('止损', { exact: true }).waitFor();
    await breakeven.getByText('净盈亏 0 元', { exact: true }).waitFor();
    await monthly.waitFor();
    assert.match(await monthPicker.innerText(), /2026.*10/);
    const octoberSummary = await monthly.innerText();
    const resultText = (label) =>
      monthly.getByText(label, { exact: true }).locator('../..').innerText();
    const currencySummary = await resultText('金额模拟');
    assert.match(currencySummary, /已平仓 26 笔/);
    assert.match(currencySummary, /净盈亏\s+\+720\s*元/);
    assert.match(currencySummary, /盈利合计\s+\+1,080 元/);
    assert.match(currencySummary, /亏损合计\s+-360 元/);
    assert.match(currencySummary, /盈利\s+9 笔/);
    assert.match(currencySummary, /亏损\s+8 笔/);
    assert.match(currencySummary, /持平\s+9 笔/);
    const pointsSummary = await resultText('点数模拟');
    assert.match(pointsSummary, /已平仓 25 笔/);
    assert.match(pointsSummary, /净盈亏\s+\+555\s*点/);
    assert.match(pointsSummary, /盈利合计\s+\+960 点/);
    assert.match(pointsSummary, /亏损合计\s+-405 点/);
    assert.match(pointsSummary, /盈利\s+8 笔/);
    assert.match(pointsSummary, /亏损\s+9 笔/);
    assert.match(pointsSummary, /持平\s+8 笔/);
    await monthPicker.click();
    await page.getByRole('option', { name: /2026.*09|2026.*9月/ }).click();
    const septemberSummary = await monthly.innerText();
    assert.match(await resultText('金额模拟'), /净盈亏\s+-45\s*元/);
    assert.match(await resultText('金额模拟'), /亏损\s+1 笔/);
    assert.match(await resultText('点数模拟'), /净盈亏\s+\+120\s*点/);
    assert.match(await resultText('点数模拟'), /盈利\s+1 笔/);
    await monthPicker.click();
    await page.getByRole('option', { name: /2026.*10/ }).click();
    assert.equal(await monthly.innerText(), octoberSummary);
    assert.equal(await list.getByRole('listitem').count(), 56);
    assert.match(await list.getByRole('listitem').nth(5).innerText(), /持仓中/);
    assert.match(await list.getByRole('listitem').nth(6).innerText(), /已平仓/);
    const viewport = sidebar
      .getByRole('tabpanel', { name: '持仓记录' })
      .locator('[data-slot="scroll-area-viewport"]');
    await viewport.evaluate((element) => {
      element.scrollTop = 320;
    });
    lastPrice = 6990.2;
    await current
      .first()
      .getByText('浮动盈亏 -2,000 元', { exact: true })
      .waitFor();
    assert.equal(
      await viewport.evaluate((element) => element.scrollTop),
      320,
      'live valuation preserves scroll',
    );
    await sidebar.getByRole('button', { name: '刷新策略持仓' }).click();
    await page.waitForResponse((response) =>
      response.url().endsWith('/monitors/positions'),
    );
    assert.equal(
      await viewport.evaluate((element) => element.scrollTop),
      320,
      'refresh preserves scroll',
    );
    await monthPicker.click();
    await page.getByRole('option', { name: /2026.*09|2026.*9月/ }).click();
    await sidebar.getByRole('button', { name: '更早持仓' }).click();
    await sidebar.getByText('历史第 2 页').waitFor();
    await page.waitForFunction(
      () =>
        [
          ...document.querySelectorAll('[aria-label="持仓记录列表"] > li'),
        ].filter((row) => row.textContent.includes('已平仓')).length === 3,
    );
    assert.equal(
      await monthly.innerText(),
      septemberSummary,
      'history pagination preserves the selected month and its totals',
    );
    await monthPicker.click();
    await page.getByRole('option', { name: /2026.*10/ }).click();
    await current.nth(5).waitFor();
    assert.equal(
      await current.count(),
      6,
      'older history retains current holdings at the top',
    );
    assert(
      await sidebar.getByRole('button', { name: '更早持仓' }).isDisabled(),
    );
    await sidebar.getByRole('button', { name: '刷新策略持仓' }).click();
    await page.waitForResponse((response) =>
      response.url().includes('before=older-cursor'),
    );
    assert.equal(await sidebar.getByText('历史第 2 页').count(), 1);
    assert(queries.at(-1).includes('before=older-cursor'));
    assert.equal(
      await monthly.innerText(),
      octoberSummary,
      'monthly totals cover all 51 October trades and do not change with pagination',
    );

    let releasePositions;
    positionsGate = new Promise((resolve) => {
      releasePositions = resolve;
    });
    await filter.click();
    await page
      .getByRole('menuitemcheckbox', { name: '突破策略', exact: true })
      .click();
    assert.equal(
      await page.getByRole('menuitemcheckbox').count(),
      3,
      'all strategy options remain available while selecting',
    );
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () =>
        document.querySelectorAll('[aria-label="持仓记录列表"] > li').length ===
        0,
    );
    assert.equal(
      await sidebar.getByText('趋势跟随策略', { exact: true }).count(),
      0,
      'changing the filter immediately hides records from the previous scope',
    );
    const singleResponse = scopeResponse(['s0']);
    positionsGate = null;
    releasePositions();
    await singleResponse;
    await history.nth(26).waitFor();
    assert.equal(await current.count(), 3);
    assert.equal(await history.count(), 27);
    assert.equal(
      await list.getByText('趋势跟随策略', { exact: true }).count(),
      0,
    );
    await sidebar.getByText('历史第 1 页').waitFor();
    assert.match(await monthly.innerText(), /720/);
    assert.doesNotMatch(await monthly.innerText(), /555/);
    await sidebar.getByRole('tab', { name: /已加载策略/ }).click();
    assert.equal(await strategies.getByRole('listitem').count(), 1);
    await strategies.getByText('突破策略', { exact: true }).waitFor();
    assert.match(
      await strategies.innerText(),
      /计算至 2026-10-29 09:40:00（北京时间）/,
    );

    await filter.click();
    assert.equal(await page.getByRole('menuitemcheckbox').count(), 3);
    await Promise.all([
      scopeResponse(['s0', 's1']),
      page
        .getByRole('menuitemcheckbox', { name: '趋势跟随策略', exact: true })
        .click(),
    ]);
    assert.equal(
      await page
        .getByRole('menuitemcheckbox', { name: '突破策略', exact: true })
        .getAttribute('aria-checked'),
      'true',
    );
    assert.equal(
      await page
        .getByRole('menuitemcheckbox', { name: '趋势跟随策略', exact: true })
        .getAttribute('aria-checked'),
      'true',
    );
    await page.keyboard.press('Escape');
    await strategies.getByRole('listitem').nth(1).waitFor();
    assert.equal(await strategies.getByRole('listitem').count(), 2);
    await sidebar.getByRole('tab', { name: '持仓记录', exact: true }).click();
    await current.nth(5).waitFor();
    assert.equal(await monthly.innerText(), octoberSummary);

    await filter.click();
    await Promise.all([
      scopeResponse(['s1']),
      page
        .getByRole('menuitemcheckbox', { name: '突破策略', exact: true })
        .click(),
    ]);
    await page.keyboard.press('Escape');
    await history.nth(25).waitFor();
    assert.equal(await current.count(), 3);
    assert.equal(await list.getByText('突破策略', { exact: true }).count(), 0);
    assert.match(await monthly.innerText(), /555/);
    assert.doesNotMatch(await monthly.innerText(), /720/);
    await clearStrategyFilter();
    assert.equal(await monthly.innerText(), octoberSummary);

    await filter.click();
    await Promise.all([
      scopeResponse(['s2']),
      page
        .getByRole('menuitemcheckbox', { name: '均值回归策略', exact: true })
        .click(),
    ]);
    assert.equal(await page.getByRole('menuitemcheckbox').count(), 3);
    await page.keyboard.press('Escape');
    await sidebar.getByText('所选策略暂无持仓记录', { exact: true }).waitFor();
    assert.equal(await list.getByRole('listitem').count(), 0);
    await sidebar.getByRole('tab', { name: /已加载策略/ }).click();
    assert.equal(await strategies.getByRole('listitem').count(), 1);
    await strategies.getByText('均值回归策略', { exact: true }).waitFor();
    await sidebar.getByRole('tab', { name: '持仓记录', exact: true }).click();
    await clearStrategyFilter();
    await history.nth(49).waitFor();
    await page.screenshot({
      path: path.join(artifacts, 'history-desktop.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: /中证1000 SSE.000852/ }).click();
    assert.equal(
      await current.count(),
      6,
      'changing the chart retains other symbols',
    );
    await sidebar.getByRole('tab', { name: /已加载策略/ }).click();
    assert.equal(await strategies.getByRole('listitem').count(), 3);
    await strategies.getByText('已暂停', { exact: true }).waitFor();
    await strategies.getByText('异常', { exact: true }).waitFor();
    const withoutPositions = strategies
      .getByRole('listitem')
      .filter({ hasText: '均值回归策略' });
    await withoutPositions.getByText('SHFE.rb2701', { exact: true }).waitFor();
    await withoutPositions.getByText('0 笔', { exact: true }).waitFor();
    await withoutPositions
      .getByText('信号通知', { exact: true })
      .locator('..')
      .getByText('已关闭', { exact: true })
      .waitFor();
    await withoutPositions
      .getByText('行情数据暂不可用', { exact: true })
      .waitFor();
    await page.screenshot({
      path: path.join(artifacts, 'strategies-desktop.png'),
      fullPage: true,
    });
    await sidebar.getByRole('tab', { name: '持仓记录', exact: true }).click();
    count = 1;
    await sidebar.getByRole('button', { name: '刷新策略持仓' }).click();
    await page.waitForFunction(
      () =>
        [
          ...document.querySelectorAll('[aria-label="持仓记录列表"] > li'),
        ].filter((row) => row.textContent.includes('持仓中')).length === 1,
    );
    failed = true;
    await sidebar.getByRole('button', { name: '刷新策略持仓' }).click();
    await sidebar.getByRole('alert').filter({ visible: true }).waitFor();
    assert.equal(
      await current.count(),
      1,
      'failed polling keeps last good snapshot',
    );
    await sidebar.getByRole('tab', { name: /已加载策略/ }).click();
    await sidebar
      .getByRole('alert')
      .getByText(/策略更新失败/)
      .waitFor();
    assert.equal(
      await strategies.getByRole('listitem').count(),
      3,
      'strategy list retains the last snapshot on failure',
    );
    failed = false;
    await sidebar
      .getByRole('button', { name: '重试策略加载' })
      .filter({ visible: true })
      .click();
    await sidebar
      .getByRole('alert')
      .filter({ visible: true })
      .waitFor({ state: 'hidden' });
    await sidebar.getByRole('tab', { name: '持仓记录', exact: true }).click();
    await page.screenshot({
      path: path.join(artifacts, 'current-desktop.png'),
      fullPage: true,
    });
    await sidebar.getByRole('tab', { name: '行情盘口', exact: true }).click();
    await sidebar.getByRole('region', { name: '买卖盘口' }).waitFor();
    await sidebar.getByRole('tab', { name: '持仓记录', exact: true }).click();
    const records = page.getByRole('region', { name: '模拟交易记录' });
    const paperStrategies = records.getByRole('heading', { name: '账户策略' });
    const chatLink = records.getByRole('link', {
      name: `打开「${paperName}」绑定的聊天`,
    });
    assert.equal(
      await chatLink.getAttribute('href'),
      '/threads/paper-strategy-chat',
    );
    const paperHistory = records.getByRole('heading', {
      name: '交易 22 笔 · 当前持仓 2 项',
    });
    const paperRows = records.getByRole('list', { name: '交易记录' });
    const holdingPnl = records
      .locator('dl')
      .filter({ has: page.getByText('持仓总盈亏', { exact: true }) });
    await paperRows.getByText(paperName).waitFor();
    await holdingPnl.getByText('+3,000 元').waitFor();
    assert.equal(await paperRows.getByRole('listitem').count(), 20);
    await records.getByRole('button', { name: '下一页' }).click();
    await paperRows.getByText('跨页持仓').waitFor();
    await paperHistory.waitFor();
    assert.equal(
      await records.getByRole('tab', { name: /成交记录|当前持仓/ }).count(),
      0,
    );
    assert.equal(await paperRows.getByRole('listitem').count(), 2);
    assert.equal(
      await records.getByRole('button', { name: '下一页' }).isDisabled(),
      true,
    );
    await holdingPnl.getByText('+3,000 元').waitFor();
    missingMark = true;
    await holdingPnl.getByText('— 元').waitFor();
    missingMark = false;
    await records.getByRole('button', { name: '上一页' }).click();
    await paperRows.getByText(paperName).waitFor();
    await records.getByRole('button', { name: '平仓', exact: true }).click();
    const orderTicket = records.getByRole('region', { name: '模拟下单' });
    const [ticketBox, positionsBox] = await Promise.all([
      orderTicket.boundingBox(),
      paperHistory.boundingBox(),
    ]);
    assert(
      ticketBox &&
        positionsBox &&
        ticketBox.x + ticketBox.width <= positionsBox.x,
    );
    await orderTicket.getByRole('button', { name: '收起下单' }).click();
    for (const width of [1280, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const [tradeButton, replayButton, panel] = await Promise.all([
        page
          .getByRole('button', { name: '模拟交易', exact: true })
          .boundingBox(),
        page
          .getByRole('button', { name: 'K 线回放', exact: true })
          .boundingBox(),
        records.boundingBox(),
      ]);
      assert(tradeButton && replayButton && panel);
      assert(tradeButton.x + tradeButton.width <= replayButton.x + 1);
      assert(Math.abs(tradeButton.y - replayButton.y) < 2);
      assert(panel.y >= replayButton.y + replayButton.height);
      const [strategyBox, historyBox] = await Promise.all([
        paperStrategies.boundingBox(),
        paperHistory.boundingBox(),
      ]);
      assert(strategyBox && historyBox);
      if (width === 390)
        assert(historyBox.y >= strategyBox.y + strategyBox.height);
      else
        assert(
          historyBox.x >= strategyBox.x + strategyBox.width,
          `交易记录在账户策略右侧 · ${width}px`,
        );
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
        `no horizontal overflow at ${width}px`,
      );
      await page.screenshot({
        path: path.join(artifacts, `current-${width}.png`),
        fullPage: true,
      });
      await sidebar.getByRole('tab', { name: /已加载策略/ }).click();
      assert.equal(await strategies.getByRole('listitem').count(), 3);
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth + 1,
        ),
        `strategy list has no horizontal overflow at ${width}px`,
      );
      await page.screenshot({
        path: path.join(artifacts, `strategies-${width}.png`),
        fullPage: true,
      });
      await sidebar.getByRole('tab', { name: '持仓记录', exact: true }).click();
    }
    await t.test(
      'create a funded account, edit execution costs, clear records and delete accounts',
      async () => {
        let input;
        await page.route('**/groups/*/selection', (route) =>
          route.fulfill({
            json: {
              id: new URL(route.request().url()).pathname.split('/').at(-2),
            },
          }),
        );
        await page.route('**/paper-trading/groups', (route) => {
          if (route.request().method() !== 'POST') return route.fallback();
          input = route.request().postDataJSON();
          return route.fulfill({
            status: 201,
            json: { id: 'new-account', ...input },
          });
        });
        await page.route('**/groups/new-account/records?*', (route) =>
          route.fulfill({ json: paperPage() }),
        );
        await page.route('**/groups/new-account/activity', (route) =>
          route.fulfill({ json: { latest: null, strategies: [] } }),
        );
        await records.getByRole('button', { name: '创建账户' }).click();
        const dialog = page.getByRole('dialog', { name: '创建模拟交易账户' });
        const capital = dialog.getByLabel('初始资金（元）');
        assert.equal(await capital.inputValue(), '1000000');
        await dialog.getByLabel('账户名称').fill('短线测试');
        await capital.fill('50000');
        await dialog.getByLabel('开仓手续费计费方式').click();
        await page.getByRole('option', { name: '成交额比例（%）' }).click();
        await dialog.getByLabel('开仓手续费', { exact: true }).fill('0.03');
        await dialog.getByLabel('平仓手续费', { exact: true }).fill('5');
        await dialog.getByLabel('滑点（最小跳动数）').fill('2');
        await dialog.getByRole('button', { name: '创建账户' }).click();
        await dialog.waitFor({ state: 'hidden' });
        assert.deepEqual(input, {
          name: '短线测试',
          settings: {
            initialCapital: 50000,
            entryFee: { mode: 'percent', value: 0.03 },
            exitFee: { mode: 'fixed', value: 5 },
            slippageTicks: 2,
          },
        });
        await records.getByText('此账户暂无交易记录').waitFor();
        assert.match(
          await records.innerText(),
          /开仓手续费 0\.03% · 平仓手续费 5 元\/笔/,
        );
        await records.getByRole('combobox', { name: '交易账户' }).click();
        await page.getByRole('option', { name: '模拟账户' }).click();
        await paperHistory.waitFor();
        const openAction = async (label) => {
          await records.getByRole('button', { name: '管理交易账户' }).click();
          await page.getByRole('menuitem', { name: label }).click();
          return page.getByRole('dialog', { name: label });
        };
        let changes,
          cleared = false,
          removed = 0;
        await page.route('**/groups/paper-group', (route) => {
          if (route.request().method() === 'PATCH') {
            changes = route.request().postDataJSON();
            const account = paperGroups.groups[0];
            return route.fulfill({
              json: {
                ...account,
                settings: { ...account.settings, ...changes },
              },
            });
          }
          if (route.request().method() === 'DELETE') {
            removed++;
            return route.fulfill({
              json: {
                groups: [{ id: 'new-account', ...input }],
                selectedGroupId: null,
              },
            });
          }
          return route.fallback();
        });
        await page.route('**/groups/paper-group/fills', (route) => {
          assert.equal(route.request().method(), 'DELETE');
          cleared = true;
          paperFills.length = 0;
          return route.fulfill({ json: { ok: true } });
        });
        const edit = await openAction('编辑手续费和滑点');
        await edit.getByLabel('开仓手续费', { exact: true }).fill('6');
        await edit.getByLabel('平仓手续费计费方式').click();
        await page.getByRole('option', { name: '成交额比例（%）' }).click();
        await edit.getByLabel('平仓手续费', { exact: true }).fill('0.15');
        await edit.getByLabel('滑点（最小跳动数）').fill('3');
        await edit.getByRole('button', { name: '保存设置' }).click();
        await edit.waitFor({ state: 'hidden' });
        assert.deepEqual(changes, {
          entryFee: { mode: 'fixed', value: 6 },
          exitFee: { mode: 'percent', value: 0.15 },
          slippageTicks: 3,
        });
        const reopened = await openAction('编辑手续费和滑点');
        assert.equal(
          await reopened.getByLabel('平仓手续费', { exact: true }).inputValue(),
          '0.15',
        );
        assert.match(
          await reopened.getByLabel('平仓手续费计费方式').innerText(),
          /成交额比例/,
        );
        await reopened.getByRole('button', { name: '取消' }).click();
        const clear = await openAction('清空记录');
        assert.match(await clear.innerText(), /模拟账户/);
        await clear.getByRole('button', { name: '取消' }).click();
        assert.equal(cleared, false);
        await (
          await openAction('清空记录')
        )
          .getByRole('button', { name: '清空记录' })
          .click();
        await records
          .getByRole('heading', { name: '交易 0 笔 · 当前持仓 0 项' })
          .waitFor();
        await holdingPnl.getByText('0 元', { exact: true }).waitFor();
        await paperStrategies.waitFor();
        assert.match(
          await records.innerText(),
          /开仓手续费 6 元\/笔 · 平仓手续费 0\.15%/,
        );
        const remove = await openAction('删除账户');
        await remove.getByRole('button', { name: '取消' }).click();
        assert.equal(removed, 0);
        await (
          await openAction('删除账户')
        )
          .getByRole('button', { name: '删除账户' })
          .click();
        await records
          .getByRole('combobox', { name: '交易账户' })
          .getByText('短线测试')
          .waitFor();
        assert.equal(removed, 1);
        await page.route('**/groups/new-account', (route) =>
          route.request().method() === 'DELETE'
            ? route.fulfill({ json: { groups: [], selectedGroupId: null } })
            : route.fallback(),
        );
        await (
          await openAction('删除账户')
        )
          .getByRole('button', { name: '删除账户' })
          .click();
        await records.getByText(/创建第一个模拟交易账户/).waitFor();
        assert.equal(
          await records.getByRole('button', { name: '管理交易账户' }).count(),
          0,
        );
      },
    );
    failed = true;
    await filter.click();
    await Promise.all([
      scopeResponse(['s2']),
      page
        .getByRole('menuitemcheckbox', { name: '均值回归策略', exact: true })
        .click(),
    ]);
    await page.keyboard.press('Escape');
    await sidebar.getByRole('alert').filter({ visible: true }).waitFor();
    assert.equal(
      await monthly.count(),
      0,
      'a failed new scope does not present missing monthly data as an empty month',
    );
    assert.equal(
      await list.getByRole('listitem').count(),
      0,
      'a failed new scope never retains the previous strategy records',
    );
    failed = false;
    await Promise.all([
      scopeResponse(['s2']),
      sidebar.getByRole('button', { name: '重试持仓加载' }).click(),
    ]);
    await sidebar.getByText('所选策略暂无持仓记录', { exact: true }).waitFor();
    empty = true;
    await Promise.all([
      scopeResponse(['s2']),
      sidebar.getByRole('button', { name: '刷新策略持仓' }).click(),
    ]);
    assert.equal(
      await filter.isEnabled(),
      true,
      'a selected strategy can still be cleared after all strategy options disappear',
    );
    await filter.click();
    await page
      .getByRole('menuitemcheckbox')
      .first()
      .waitFor({ state: 'hidden' });
    await Promise.all([
      scopeResponse([]),
      page.getByRole('menuitem', { name: '全部策略', exact: true }).click(),
    ]);
    await sidebar
      .getByText('尚未添加策略', { exact: true })
      .filter({ visible: true })
      .waitFor();
    await sidebar.getByRole('tab', { name: /已加载策略/ }).click();
    await sidebar
      .getByText('尚未添加策略', { exact: true })
      .filter({ visible: true })
      .waitFor();
    empty = false;
    const defaults = { fast: 10, slow: 30, duration: 60 };
    const strategy = {
      id: 'custom',
      name: '参数测试',
      status: 'active',
      enabled: true,
      version_count: 1,
    };
    const version = {
      id: 'pinned-version',
      strategy_id: strategy.id,
      number: 2,
      parameters: defaults,
    };
    let loaded;
    await page.route('**/strategies', (route) =>
      route.fulfill({ json: [strategy] }),
    );
    await page.route('**/strategies/template', (route) =>
      route.fulfill({ json: { canRun: true } }),
    );
    await page.route('**/strategies/custom/primary-version', (route) =>
      route.fulfill({ json: version }),
    );
    await page.route('**/strategies/custom/monitors', (route) => {
      const input = route.request().postDataJSON();
      assert.equal(input.version_id, version.id);
      assert.deepEqual(input.parameter_overrides, { ...defaults, fast: 7 });
      assert.equal(input.participation_rate, 0.2);
      assert.equal(input.slippage_ticks, 1);
      loaded = {
        ...monitors[0],
        id: 'custom-run',
        attachment_id: 'custom-run',
        revision: 1,
        strategy_name: strategy.name,
        strategy_id: strategy.id,
        signals: [],
        overlay: { updated_at: null, levels: [] },
        config: {
          ...monitors[0].config,
          symbol: input.symbol,
          display_symbol: input.display_symbol,
          option_execution: input.option_execution,
          participation_rate: input.participation_rate,
          slippage_ticks: input.slippage_ticks,
          parameters: input.parameter_overrides,
        },
      };
      monitors.push(loaded);
      return route.fulfill({ json: loaded, status: 201 });
    });
    await page.route('**/strategies/monitors?*', (route) =>
      route.fulfill({ json: loaded ? [loaded] : [] }),
    );
    await page.route('**/strategies/monitors/custom-run/parameters', (route) =>
      route.fulfill({
        json: {
          defaults,
          current: loaded.config.parameters,
          fill_settings: { participation_rate: 0.2, slippage_ticks: 1 },
          revision: 1,
          canEdit: true,
        },
      }),
    );
    await page.route('**/strategies/monitors/custom-run', (route) => {
      const input = route.request().postDataJSON();
      assert.deepEqual(input, {
        revision: 1,
        parameter_overrides: { ...defaults, duration: 300 },
        participation_rate: 0.5,
        slippage_ticks: 0,
      });
      loaded = {
        ...loaded,
        id: 'recalculated',
        revision: 2,
        status: 'starting',
        config: {
          ...loaded.config,
          duration: 300,
          participation_rate: input.participation_rate,
          slippage_ticks: input.slippage_ticks,
          parameters: input.parameter_overrides,
        },
      };
      monitors[monitors.length - 1] = loaded;
      return route.fulfill({ json: loaded });
    });
    await page.getByRole('button', { name: '策略菜单' }).click();
    await page.getByRole('menuitem', { name: '添加策略提示' }).click();
    const picker = page.getByRole('dialog', { name: /添加策略提示/ });
    await picker.getByLabel('信号标的').fill('KQ.m@CFFEX.IM');
    await picker.getByLabel('信号标的').press('Tab');
    assert.equal(await picker.getByLabel('成交量参与率').inputValue(), '0.1');
    await picker.getByLabel('成交量参与率').fill('0');
    await picker
      .getByRole('alert')
      .filter({ hasText: '参与率须大于' })
      .waitFor();
    assert.equal(
      await picker
        .getByRole('button', { name: '添加', exact: true })
        .isDisabled(),
      true,
    );
    await picker.getByLabel('成交量参与率').fill('0.2');
    await picker.getByLabel('滑点（最小跳动数）').fill('1');
    await picker.getByRole('spinbutton', { name: 'fast' }).fill('7');
    await picker.getByRole('button', { name: '添加', exact: true }).click();
    await picker.waitFor({ state: 'hidden' });
    const card = strategies
      .getByRole('listitem')
      .filter({ hasText: strategy.name });
    const visibility = card.getByRole('switch', { name: /图表显示/ });
    await visibility.click();
    await card.getByRole('button', { name: '编辑 参数测试 参数' }).click();
    const editor = page.getByRole('dialog', { name: '策略参数 · 参数测试' });
    assert.equal(await editor.getByLabel('成交量参与率').inputValue(), '0.2');
    assert.equal(
      await editor.getByLabel('滑点（最小跳动数）').inputValue(),
      '1',
    );
    await editor.getByLabel('成交量参与率').fill('0.5');
    await editor.getByLabel('滑点（最小跳动数）').fill('0');
    assert.equal(
      await editor.getByRole('spinbutton', { name: 'fast' }).inputValue(),
      '7',
    );
    await editor.getByRole('button', { name: '恢复版本默认值' }).click();
    assert.equal(
      await editor.getByRole('spinbutton', { name: 'fast' }).inputValue(),
      '10',
    );
    await editor.getByRole('spinbutton', { name: 'duration' }).fill('300');
    await editor.getByRole('button', { name: '应用并重新计算' }).click();
    await editor.waitFor({ state: 'hidden' });
    await card.getByText('准备中', { exact: true }).waitFor();
    assert.equal(await visibility.getAttribute('aria-checked'), 'false');

    let removeAttempts = 0;
    await page.route('**/strategies/monitors/recalculated', (route) => {
      assert.equal(route.request().method(), 'PATCH');
      assert.deepEqual(route.request().postDataJSON(), {
        revision: 2,
        deleted: true,
        enabled: false,
      });
      if (++removeAttempts === 1)
        return route.fulfill({
          status: 409,
          json: { code: 'MONITOR_CONFLICT' },
        });
      const deleted = { ...loaded, deleted: true, enabled: false };
      monitors.splice(monitors.indexOf(loaded), 1);
      loaded = undefined;
      return route.fulfill({ json: deleted });
    });
    const remove = card.getByRole('button', { name: /移除 参数测试/ });
    await Promise.all([
      page.waitForResponse((response) => response.status() === 409),
      remove.click(),
    ]);
    assert.equal(await card.isVisible(), true);
    await remove.click();
    await card.waitFor({ state: 'detached' });
    assert.equal(removeAttempts, 2);
    assert.equal(await strategies.getByRole('listitem').count(), 3);
    const menu = page.getByRole('button', { name: '策略菜单' });
    assert.match(await menu.innerText(), /0/);
    assert.deepEqual(errors, []);
  },
);

test(
  'market search opens live and cached symbols independently of the watchlist',
  { timeout: 100000 },
  async (t) => {
    const { page, marketUrl, errors } = await marketBrowser(t);
    const historical = 'CFFEX.IM2610';
    const live = 'CFFEX.IM2612';
    const limited = 'CFFEX.IM2702';
    const catalog = [historical, live, limited].map((symbol) => ({
      symbol,
      name: symbol.split('.')[1],
      exchange: 'CFFEX',
      kind: 'future',
      product: 'IM',
      underlying: '',
      priceTick: 0.2,
      localHistory: true,
      expired: symbol === historical,
    }));
    const favorites = new Map([
      [historical, { ...catalog[0], enabled: false }],
    ]);
    const favoriteWrites = [];
    const requests = [];
    const released = new Set();
    const marketView = new Map();
    let quotePrice = 7321.2;
    await page.route('**/api/plugins/vibe-quant/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname.endsWith('/paper-group/records'))
        return route.fulfill({ json: paperPage() });
      if (url.pathname.endsWith('/paper-trading/groups'))
        return route.fulfill({ json: paperGroups });
      const endpoint = url.pathname.replace('/api/plugins/vibe-quant/', '');
      const symbol = url.searchParams.get('symbol');
      if (endpoint === 'paper-trading/instruments') {
        assert.equal(url.searchParams.get('product'), 'CFFEX.IM');
        const query = url.searchParams.get('q');
        const stocks = [
          { symbol: 'SSE.600000', name: '浦发银行', kind: 'stock' },
        ];
        const items = query
          ? [...catalog, ...stocks].filter(
              (item) =>
                !item.expired &&
                (item.symbol.includes(query) || item.name.includes(query)),
            )
          : catalog.filter((item) => !item.expired);
        return route.fulfill({ json: { items, nextCursor: null } });
      }
      if (endpoint === 'watchlist' && request.method() === 'POST') {
        const added = request.postDataJSON().symbol;
        favoriteWrites.push(['add', added]);
        const entry = {
          ...catalog.find((item) => item.symbol === added),
          enabled: true,
        };
        favorites.set(added, entry);
        return route.fulfill({ json: entry, status: 201 });
      }
      if (endpoint === 'watchlist')
        return route.fulfill({ json: [...favorites.values()] });
      if (endpoint.startsWith('watchlist/') && request.method() === 'DELETE') {
        const deleted = endpoint.slice('watchlist/'.length);
        favoriteWrites.push(['remove', deleted]);
        favorites.delete(deleted);
        return route.fulfill({ json: { deleted: true } });
      }
      if (endpoint === 'instruments') {
        return route.fulfill({
          json: {
            items: catalog.filter((item) =>
              item.symbol.includes(url.searchParams.get('q') ?? ''),
            ),
            nextCursor: null,
          },
        });
      }
      if (endpoint.startsWith('market-view/')) {
        const id = endpoint.split('/')[1];
        if (request.method() === 'DELETE') {
          if (marketView.get(id) !== symbol)
            return route.fulfill({
              status: 400,
              json: { code: 'INVALID_SYMBOL' },
            });
          released.add(id);
          return route.fulfill({ json: { released: true } });
        }
        const viewed = request.postDataJSON().symbol;
        const instrument = catalog.find((entry) => entry.symbol === viewed);
        if (!instrument)
          return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } });
        marketView.set(id, viewed);
        return route.fulfill({
          json: {
            instrument,
            mode:
              viewed === historical
                ? 'history'
                : viewed === limited
                  ? 'limit'
                  : 'live',
            availableDurations: viewed === historical ? [86400] : [60, 86400],
          },
        });
      }
      if (endpoint === 'snapshot') {
        const subscribed = [
          ...new Set([...favorites.keys(), ...(symbol ? [symbol] : [])]),
        ];
        return route.fulfill({
          json: {
            status: {
              engine: 'tqsdk',
              state: 'syncing',
              message: '实时订阅已连接',
            },
            engines: ['tqsdk'],
            quotes: subscribed.map((symbol) => ({
              symbol,
              time: start,
              open: quotePrice,
              last: quotePrice,
            })),
            orderBooks: subscribed.map((symbol) => ({
              symbol,
              sourceTime: start,
              receivedAt: start,
              bidPrices: [quotePrice],
              askPrices: [quotePrice + 0.2],
              bidVolumes: [13],
              askVolumes: [16],
            })),
          },
        });
      }
      if (endpoint === 'bars') {
        const duration = Number(url.searchParams.get('duration'));
        requests.push({
          symbol,
          duration,
          around: url.searchParams.get('around'),
          monitor: url.searchParams.get('monitor'),
        });
        if (
          symbol === historical &&
          !url.searchParams.has('monitor') &&
          duration !== 86400
        )
          return route.fulfill({ json: [] });
        const bars = Array.from({ length: 4 }, (_, i) => ({
          symbol,
          duration,
          time: start + i * duration,
          open: 7250,
          high: 7255 + i,
          low: 7245,
          close: 7251 + i,
          volume: 100 + i,
        }));
        return route.fulfill({
          json: url.searchParams.has('around')
            ? { bars, targetTime: Number(url.searchParams.get('around')) }
            : bars,
        });
      }
      if (endpoint === 'product-sync')
        return route.fulfill({
          json: {
            options: [],
            matched: 0,
            ready: 0,
            selectedContracts: 0,
            writable: true,
          },
        });
      if (endpoint.endsWith('/monitors/positions'))
        return route.fulfill({
          json: {
            strategies: [],
            monitors: [],
            open: [],
            history: [],
            monthly: [],
            next: null,
          },
        });
      return route.fulfill({ json: [] });
    });

    async function result(symbol) {
      await page.getByRole('button', { name: '搜索代码或名称' }).click();
      const dialog = page.getByRole('dialog', { name: '搜索行情' });
      await dialog.getByRole('textbox').fill(symbol);
      const link = dialog.getByRole('link', { name: `查看 ${symbol} 行情` });
      const href = new URL(await link.getAttribute('href'), marketUrl);
      assert.equal(href.pathname, '/vibe-quant');
      assert.equal(href.searchParams.get('symbol'), symbol);
      return { dialog, link };
    }
    async function verifySelection(symbol, label) {
      await page.waitForURL(
        (url) =>
          url.pathname === '/vibe-quant' &&
          url.searchParams.get('symbol') === symbol,
      );
      await page.getByText(label, { exact: true }).waitFor();
      await page
        .getByRole('button', { name: 'K 线回放', exact: true, disabled: false })
        .waitFor();
      assert.ok(
        requests.some((query) => query.symbol === symbol && !query.monitor),
      );
    }

    await page.goto(marketUrl, { timeout: 45000 });
    const watchlist = page.getByRole('complementary', { name: '我的自选' });
    await watchlist.getByRole('button', { name: '自动同步品种' }).click();
    const productSearch = page.getByRole('textbox', { name: '搜索品种' });
    await productSearch.waitFor();
    await productSearch.press('Escape');
    assert.equal(await page.getByText('量化行情', { exact: false }).count(), 0);
    assert.equal(await page.getByText('实时订阅已连接').count(), 0);
    await page.getByRole('button', { name: '移除 IM2610 自选' }).click();
    await page
      .getByRole('button', { name: '移除 IM2610 自选' })
      .waitFor({ state: 'detached' });

    const activeResult = await result(live);
    await activeResult.link.focus();
    await activeResult.link.press('Enter');
    await verifySelection(live, '实时行情');
    assert.equal(
      new URL(page.url()).pathname + new URL(page.url()).search,
      '/vibe-quant?symbol=CFFEX.IM2612',
    );
    const liveSession = [...marketView].find(
      ([, symbol]) => symbol === live,
    )?.[0];
    assert.ok(liveSession, 'opening a live symbol starts a chart session');
    await page.getByRole('tab', { name: '行情盘口' }).click();
    const book = page.getByRole('region', { name: '买卖盘口' });
    await book.getByText('7,321.20', { exact: true }).waitFor();
    quotePrice = 7329.4;
    await book.getByText('7,329.40', { exact: true }).waitFor();
    await page
      .getByLabel('行情概览', { exact: true })
      .getByText('7,329.40', { exact: true })
      .waitFor();

    await page.getByRole('button', { name: '模拟交易', exact: true }).click();
    const ticket = page.getByRole('region', { name: '模拟下单' });
    const picker = page.getByRole('dialog', { name: '选择交易标的' });
    const choose = ticket.getByRole('button', { name: '选择标的' });
    await ticket.getByRole('spinbutton').fill('3');
    await choose.click();
    await picker.getByRole('button', { name: new RegExp(limited) }).waitFor();
    assert.equal(await picker.getByRole('textbox').inputValue(), '');
    await picker.getByRole('textbox').press('Escape');
    assert.equal(await ticket.getByRole('spinbutton').inputValue(), '3');
    await choose.click();
    await picker.getByRole('textbox').fill('浦发');
    await picker.getByRole('button', { name: /SSE\.600000/ }).waitFor();
    await picker.getByRole('textbox').fill('');
    await picker.getByRole('button', { name: new RegExp(limited) }).click();
    await picker.waitFor({ state: 'hidden' });
    await ticket.getByText(limited, { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('symbol'), live);
    await ticket.getByRole('button', { name: '收起下单' }).click();

    await (await result(historical)).link.click();
    await verifySelection(historical, '历史行情');
    assert.ok(
      requests.some(
        (query) => query.symbol === historical && query.duration === 86400,
      ),
      'a retired contract with only cached daily candles opens its available period',
    );
    assert.ok(
      released.has(liveSession),
      'switching releases the chart-only live subscription',
    );
    assert.deepEqual(favoriteWrites, [['remove', historical]]);
    await page.reload();
    await verifySelection(historical, '历史行情');
    await page.goBack();
    await verifySelection(live, '实时行情');
    await page.goForward();
    await verifySelection(historical, '历史行情');
    await (await result(limited)).link.click();
    await verifySelection(limited, '实时名额已满');
    assert.deepEqual([...favorites], []);

    const addResult = await result(live);
    await addResult.dialog.getByRole('button', { name: '加入自选' }).click();
    await addResult.dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(favoriteWrites, [
      ['remove', historical],
      ['add', live],
    ]);
    assert.deepEqual([...favorites.keys()], [live]);
    const notification = new URL('/plugins/vibe-quant/', marketUrl);
    notification.search = new URLSearchParams({
      symbol: historical,
      monitor: 'past-trade',
      time: String(start),
      duration: '300',
    });
    const monitorRead = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname.endsWith('/bars') &&
        url.searchParams.get('monitor') === 'past-trade' &&
        url.searchParams.get('around') === String(start)
      );
    });
    await page.goto(notification.href);
    await monitorRead;
    const canonical = new URL(page.url());
    assert.equal(canonical.pathname, '/vibe-quant');
    assert.deepEqual(
      Object.fromEntries(canonical.searchParams),
      Object.fromEntries(notification.searchParams),
    );

    await t.test(
      'signed-out market deep link survives refreshing login and submitting the sign-in form',
      async () => {
        favorites.clear();
        const beforeLogin = favoriteWrites.length;
        let signedIn = false;
        await page.route('**/api/auth/get-session**', (route) =>
          signedIn
            ? route.fallback()
            : route.fulfill({ body: 'null', contentType: 'application/json' }),
        );
        await page.route('**/api/auth/registration-status', (route) =>
          route.fulfill({
            json: {
              appName: 'Test',
              registrationEnabled: false,
              requestLoggingEnabled: false,
              messageCompressionTokens: 1024,
              e2bDesktopEnabled: false,
              e2bDesktopApiUrl: '',
              e2bDesktopTemplate: '',
              e2bDesktopTimeoutSeconds: 60,
              e2bDesktopHasApiKey: false,
              e2bDesktopManaged: false,
            },
          }),
        );
        await page.route('**/api/auth/sign-in/username', (route) => {
          const credentials = route.request().postDataJSON();
          signedIn =
            credentials.username === 'fixture_viewer' &&
            credentials.password === 'test-market-only';
          return signedIn
            ? route.fulfill({
                json: {
                  token: 'test-session',
                  user: { id: 'market-reader', username: 'fixture_viewer' },
                },
              })
            : route.fulfill({
                status: 401,
                json: { code: 'INVALID_CREDENTIALS' },
              });
        });

        const requested = new URL('/vibe-quant?symbol=CFFEX.IM2612', marketUrl);
        await page.goto(requested.href);
        await page.waitForURL((url) => url.pathname === '/login');
        assert.equal(
          new URL(page.url()).searchParams.get('returnTo'),
          requested.pathname + requested.search,
        );
        await page.getByRole('button', { name: '登录', exact: true }).waitFor();
        await page.reload();
        await page.getByLabel('用户名', { exact: true }).fill('fixture_viewer');
        await page.locator('input[name=password]').fill('test-market-only');
        await page.getByRole('button', { name: '登录', exact: true }).click();
        await verifySelection(live, '实时行情');
        assert.equal(page.url(), requested.href);
        assert.equal(signedIn, true);
        assert.equal(favoriteWrites.length, beforeLogin);
        assert.deepEqual([...favorites], []);
      },
    );
    assert.deepEqual(errors, []);
  },
);

test(
  'smart option previews follow main-contract rolls and paper tickets preserve explicit choices',
  { timeout: 90000 },
  async (t) => {
    const { page, marketUrl, errors } = await marketBrowser(t);
    const main = 'KQ.m@CFFEX.IM',
      stock = 'SSE.600000',
      future = 'SHFE.au2612';
    let actual = 'CFFEX.IM2612';
    let putStrike = 7000;
    const picks = [];
    const preferences = new Map();
    const instruments = [
      [main, 'IM主连', 'continuous'],
      [stock, '浦发银行', 'stock'],
      [future, '沪金2612', 'future'],
    ].map(([symbol, name, kind]) => ({
      symbol,
      name,
      kind,
      enabled: true,
      priceTick: 0.2,
    }));
    await page.route('**/api/plugins/vibe-quant/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/paper-group/records'))
        return route.fulfill({ json: paperPage() });
      if (url.pathname.endsWith('/paper-trading/groups'))
        return route.fulfill({ json: paperGroups });
      const symbol = url.searchParams.get('symbol');
      let json = [];
      if (url.pathname.endsWith('/watchlist')) json = instruments;
      if (url.pathname.endsWith('/snapshot'))
        json = {
          status: { engine: 'tqsdk' },
          engines: ['tqsdk'],
          quotes: [{ symbol: main, underlying: actual }],
          orderBooks: [],
        };
      if (url.pathname.endsWith('/product-sync'))
        json = { options: [], matched: 2, ready: 2 };
      if (url.pathname.endsWith('/monitors/positions'))
        json = {
          open: [],
          history: [],
          strategies: [],
          monitors: [],
          monthly: [],
          next: null,
        };
      if (
        url.pathname.endsWith('/option-preference') &&
        route.request().method() === 'PUT'
      ) {
        const { symbol: preference, mode } = route.request().postDataJSON();
        preferences.set(preference, mode);
        return route.fulfill({ json: { mode } });
      }
      if (url.pathname.endsWith('/option-preview')) {
        const mode =
          url.searchParams.get('mode') ??
          preferences.get(url.searchParams.get('preference')) ??
          'off';
        json = {
          available: symbol !== stock,
          ...(url.searchParams.has('preference') && { mode }),
        };
        if (mode !== 'off') {
          picks.push([symbol, mode]);
          const series = symbol.replace('IM', 'MO');
          json = {
            ...json,
            asOf: start + 60,
            call: series + '-C-7000',
            put: series + '-P-' + putStrike,
          };
        }
      }
      await route.fulfill({ json });
    });
    await page.goto(marketUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    const select = page.getByRole('combobox', { name: '智能选约规则' });
    await select.waitFor({ timeout: 60000 });
    assert.deepEqual(picks, []);
    await page.getByRole('button', { name: '模拟交易', exact: true }).click();
    const ticket = page.getByRole('region', { name: '模拟下单' });
    const actions = ticket.getByRole('group', { name: '下单操作' });
    const direct = actions.getByRole('button', { name: 'IM 期货交易' });
    const call = actions.getByRole('button', {
      name: /选择看涨合约 CFFEX.MO2612-C-7000/,
    });
    const put = actions.getByRole('button', {
      name: /选择看跌合约 CFFEX.MO2612-P-7000/,
    });
    await direct.waitFor();
    assert.equal(await direct.getAttribute('aria-pressed'), 'true');
    await put.click();
    await ticket.getByText('CFFEX.MO2612-P-7000', { exact: true }).waitFor();
    assert.equal(await put.getAttribute('aria-pressed'), 'true');
    await call.click();
    await ticket.getByText('CFFEX.MO2612-C-7000', { exact: true }).waitFor();
    assert.equal(await call.getAttribute('aria-pressed'), 'true');
    assert.equal(new URL(page.url()).searchParams.get('symbol') ?? main, main);
    assert.equal(await direct.getAttribute('aria-pressed'), 'false');
    assert.equal(preferences.size, 0);
    await select.click();
    await page.getByRole('option', { name: '三分之一时间价值' }).click();
    await page.getByText('CFFEX.MO2612-P-7000', { exact: true }).waitFor();
    putStrike = 7100;
    await page
      .getByText('CFFEX.MO2612-P-7100', { exact: true })
      .waitFor({ timeout: 25000 });
    actual = 'CFFEX.IM2701';
    await page.getByText('CFFEX.MO2701-C-7000', { exact: true }).waitFor();
    await ticket.getByText('CFFEX.MO2612-C-7000', { exact: true }).waitFor();
    await direct.click();
    await ticket.getByText('CFFEX.IM2612', { exact: true }).waitFor();
    assert.equal(
      await page.getByText('CFFEX.MO2612-P-7100', { exact: true }).count(),
      0,
    );
    await select.click();
    await page.getByRole('option', { name: '智能选约 · 关闭' }).click();
    await page
      .getByText('CFFEX.MO2701-C-7000', { exact: true })
      .waitFor({ state: 'detached' });
    const stockCheck = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname.endsWith('/option-preview') &&
        url.searchParams.get('symbol') === stock
      );
    });
    await page.getByRole('button', { name: /浦发银行.*SSE.600000/ }).click();
    await stockCheck;
    await ticket.getByText(stock, { exact: true }).waitFor();
    assert.equal(
      await actions.getByRole('group', { name: '交易合约' }).count(),
      0,
    );
    await select.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: /沪金2612.*SHFE.au2612/ }).click();
    await ticket.getByRole('button', { name: 'AU 期货交易' }).waitFor();
    await actions
      .getByRole('button', { name: /选择看跌合约 SHFE.au2612/ })
      .waitFor();
    await select.waitFor();
    assert.match(await select.innerText(), /关闭/);
    assert.deepEqual(
      [...new Set(picks.map(([symbol]) => symbol))],
      ['CFFEX.IM2612', 'CFFEX.IM2701', 'SHFE.au2612'],
    );
    assert.ok(picks.every(([, mode]) => mode === 'time_value_third'));
    assert.deepEqual(errors, []);
  },
);

test(
  'GEX main indicator reads on demand and its draggable ORB-style panel persists and resets',
  { timeout: 90000 },
  async (t) => {
    const { page, marketUrl, errors, artifacts } = await marketBrowser(t);
    const symbol = watchlist[0].symbol;
    const second = {
      ...watchlist[0],
      symbol: 'CFFEX.IM2612',
      name: '次月合约',
    };
    const ih = {
      ...watchlist[0],
      symbol: 'KQ.m@CFFEX.IH',
      kind: 'continuous',
      name: '上证50主连',
    };
    const csi300 = { ...watchlist[1], symbol: 'SSE.000300', name: '沪深300' };
    const seen = [];
    await page.addInitScript(() => {
      const key = 'vibe-quant:indicators:v1';
      if (!localStorage.getItem(key))
        localStorage.setItem(
          key,
          JSON.stringify({ ma: { parameters: { period1: 8 } } }),
        );
    });
    await page.route('**/api/plugins/vibe-quant/**', async (route) => {
      const url = new URL(route.request().url());
      let json = [];
      if (url.pathname.endsWith('/activity'))
        json = { latest: null, strategies: [] };
      if (url.pathname.endsWith('/watchlist'))
        json = [watchlist[0], second, ih, csi300];
      if (url.pathname.endsWith('/paper-trading/groups')) json = paperGroups;
      if (url.pathname.endsWith('/paper-group/records')) json = paperPage();
      if (url.pathname.endsWith('/snapshot'))
        json = {
          status: { engine: 'tqsdk', state: 'syncing' },
          engines: ['tqsdk'],
          quotes: [],
          orderBooks: [],
        };
      if (url.pathname.endsWith('/product-sync'))
        json = { options: [], matched: 1, ready: 1 };
      if (url.pathname.endsWith('/monitors/positions'))
        json = {
          open: [],
          history: [],
          strategies: [],
          monitors: [],
          monthly: [],
          next: null,
        };
      if (url.pathname.includes('/market-view/'))
        json = { instrument: watchlist[1], mode: 'history' };
      if (url.pathname.endsWith('/bars'))
        json = Array.from({ length: 60 }, (_, i) => ({
          symbol: url.searchParams.get('symbol'),
          time: start + i * 60,
          duration: 60,
          open: 6380,
          high: url.searchParams.get('symbol') === csi300.symbol ? 6404 : 6388,
          low: 6378,
          close: url.searchParams.get('symbol') === csi300.symbol ? 6400 : 6384,
          volume: 100,
        }));
      if (url.pathname.endsWith('/gex')) {
        seen.push(new URLSearchParams(url.search));
        const target = url.searchParams.get('symbol');
        const option =
          target === ih.symbol ? 'HO' : target === csi300.symbol ? 'IO' : 'MO';
        json = {
          snapshot: {
            asOf: Number(url.searchParams.get('asOf')),
            expiries: ['2026-11-20'],
            spot: 6400,
            future: target === csi300.symbol ? 6400 : 6384,
            covered: 9,
            contracts: 10,
            call: 128000000,
            put: -295000000,
            strikes: [
              [6600, 12000000, 2],
              [6500, 66000000, 2],
              [6400, -56000000, 2],
              [6300, -169000000, 2],
              [6200, -20000000, 1],
            ].map(([strike, net, covered]) => ({
              strike,
              net,
              covered,
              contracts: 2,
            })),
            callWall: 6500,
            putWall: 6300,
            flip: 6350,
            atmIv: 21,
            skew: 3.2,
            atmGamma: 0.001,
            atmContract: `CFFEX.${option}2611-C-6400`,
          },
        };
      }
      await route.fulfill({ json });
    });
    await page.goto(marketUrl + '?duration=60&symbol=' + symbol, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    const menu = page.getByRole('button', { name: '主图指标', exact: true });
    await menu.click({ timeout: 60000 });
    assert.equal(seen.length, 0);
    await page
      .getByRole('menuitemcheckbox', { name: 'GEX · 期权 Gamma 敞口' })
      .click();
    await page.keyboard.press('Escape');
    const panel = page.getByRole('region', {
        name: 'GEX · MO 期权',
        exact: true,
      }),
      handle = panel.getByRole('button', { name: /移动/ });
    await panel.getByText('负 Gamma', { exact: true }).waitFor();
    const table = panel.getByRole('table');
    for (const [im, strike, marker] of [
      ['6,384.0', '6,400', 'IM 现价'],
      ['6,334.0', '—', 'Gamma Flip'],
      ['6,484.0', '6,500', 'Call Wall'],
      ['6,284.0', '6,300', 'Put Wall'],
    ]) {
      const row = table.getByRole('row').filter({
        has: page.getByRole('rowheader', { name: im, exact: true }),
      });
      await row.getByRole('cell', { name: strike, exact: true }).waitFor();
      await row.getByText(marker, { exact: true }).waitFor();
    }
    await table.getByText('-2,000万*', { exact: true }).waitFor();
    await panel.screenshot({ path: path.join(artifacts, 'gex-profile.png') });
    await panel.getByRole('tab', { name: '指标明细' }).click();
    await panel.getByText('6,484.0', { exact: true }).waitFor();
    await panel.getByRole('tab', { name: '行权价分布' }).click();
    assert.equal(seen.at(-1).get('scope'), 'near');
    const initial = await panel.boundingBox(),
      grip = await handle.boundingBox();
    await page.mouse.move(grip.x + 12, grip.y + 8);
    await page.mouse.down();
    await page.mouse.move(grip.x - 140, grip.y + 105, { steps: 9 });
    await page.mouse.up();
    const moved = await panel.boundingBox();
    assert.ok(moved.x < initial.x - 90 && moved.y > initial.y + 60);
    const resize = panel.getByRole('button', { name: /调整.*面板大小/ });
    const corner = await resize.boundingBox();
    await page.mouse.move(corner.x + 8, corner.y + 8);
    await page.mouse.down();
    await page.mouse.move(corner.x + 85, corner.y + 52, { steps: 7 });
    await page.mouse.up();
    const enlarged = await panel.boundingBox();
    assert.ok(
      enlarged.width > moved.width + 65 && enlarged.height > moved.height + 35,
    );
    await resize.focus();
    await page.keyboard.press('ArrowLeft');
    const sized = await panel.boundingBox();
    assert.ok(sized.width < enlarged.width - 5);

    await t.test(
      'each symbol restores its own main and sub indicators, parameters and dashboard layout',
      async () => {
        async function maPeriod(expected, next) {
          await menu.click();
          await page.getByRole('menuitem', { name: '设置 MA 均线' }).click();
          const dialog = page.getByRole('dialog', { name: /MA 均线 设置/ });
          const period = dialog.getByLabel('周期 1', { exact: true });
          assert.equal(await period.inputValue(), String(expected));
          if (next !== undefined) await period.fill(String(next));
          await dialog
            .getByRole('button', {
              name: next === undefined ? '取消' : '应用参数',
            })
            .click();
        }
        async function rsi(expected, toggle = false) {
          await page.getByRole('button', { name: '副图指标' }).click();
          const checkbox = page.getByRole('menuitemcheckbox', {
            name: 'RSI',
            exact: true,
          });
          assert.equal(
            await checkbox.getAttribute('aria-checked'),
            String(expected),
          );
          if (toggle) await checkbox.click();
          await page.keyboard.press('Escape');
        }
        await maPeriod(8, 13);
        await rsi(false, true);
        await page
          .getByRole('button', { name: /次月合约 CFFEX.IM2612/ })
          .click();
        await panel.waitFor({ state: 'hidden' });
        await maPeriod(8, 21);
        await rsi(false);
        await menu.click();
        const gex = page.getByRole('menuitemcheckbox', {
          name: 'GEX · 期权 Gamma 敞口',
        });
        assert.equal(await gex.getAttribute('aria-checked'), 'false');
        await gex.click();
        await page.keyboard.press('Escape');
        await panel.getByText('负 Gamma', { exact: true }).waitFor();
        const other = await panel.boundingBox();
        assert.ok(
          Math.abs(other.width - initial.width) < 2 &&
            Math.abs(other.x - initial.x) < 5,
        );
        await menu.click();
        await gex.click();
        await page.keyboard.press('Escape');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await maPeriod(21);
        await rsi(false);
        await page
          .getByRole('button', { name: /中证1000期货 CFFEX.IM2611/ })
          .click();
        await maPeriod(13);
        await rsi(true);
        await page.getByRole('combobox', { name: '视图周期' }).click();
        await page.getByRole('option', { name: '5 分钟', exact: true }).click();
        await maPeriod(13);
        await rsi(true);
      },
    );
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await panel
      .getByText('负 Gamma', { exact: true })
      .waitFor({ timeout: 30000 });
    const restored = await panel.boundingBox();
    assert.ok(
      Math.abs(restored.width - sized.width) < 2 &&
        Math.abs(restored.height - sized.height) < 2,
    );
    assert.ok(
      Math.abs(restored.x - sized.x) < 5 && Math.abs(restored.y - sized.y) < 5,
    );
    await handle.focus();
    await page.keyboard.press('ArrowRight');
    assert.ok((await panel.boundingBox()).x > restored.x + 4);
    await panel.getByRole('button', { name: /复位/ }).click();
    const reset = await panel.boundingBox();
    assert.ok(
      Math.abs(reset.width - initial.width) < 2 &&
        Math.abs(reset.height - initial.height) < 2,
    );
    assert.ok(Math.abs(reset.x - initial.x) < 5);
    await menu.click();
    await page
      .getByRole('menuitemcheckbox', { name: 'GEX · 期权 Gamma 敞口' })
      .click();
    await panel.waitFor({ state: 'hidden' });
    await page.keyboard.press('Escape');
    for (const [item, option, marker, wall] of [
      [ih, 'HO', 'IH 现价', '6,484.0'],
      [csi300, 'IO', '指数现价', '6,500'],
    ]) {
      await page
        .getByRole('button', {
          name: new RegExp(item.name + ' ' + item.symbol),
        })
        .click();
      await menu.click();
      await page
        .getByRole('menuitemcheckbox', { name: 'GEX · 期权 Gamma 敞口' })
        .click();
      await page.keyboard.press('Escape');
      const next = page.getByRole('region', {
        name: `GEX · ${option} 期权`,
        exact: true,
      });
      await next.getByText(`净 GEX · ${option}2611`, { exact: true }).waitFor();
      await next.getByText(marker, { exact: true }).waitFor();
      await next
        .getByRole('row')
        .filter({ hasText: 'Call Wall' })
        .getByRole('rowheader', { name: wall, exact: true })
        .waitFor();
      assert.equal(seen.at(-1).get('symbol'), item.symbol);
      await next.screenshot({
        path: path.join(artifacts, `gex-${option}.png`),
      });
    }
    assert.deepEqual(errors, []);
  },
);

test(
  'Binance paper trading creates a crypto account and submits perpetual and spot orders',
  { timeout: 90000 },
  async (t) => {
    const { page, marketUrl, errors } = await marketBrowser(t);
    const spot = 'BINANCE.BTCUSDT';
    const perp = spot + '-PERP';
    const eth = 'BINANCE.ETHUSDT';
    const pairs = [spot, perp, eth].map((symbol) => ({
      symbol,
      name:
        symbol === eth
          ? 'ETH/USDT'
          : symbol === spot
            ? 'BTC/USDT'
            : 'BTC/USDT 永续',
      exchange: 'BINANCE',
      product: symbol === eth ? 'ETH' : 'BTC',
      kind: 'crypto',
      priceTick: 0.1,
      volumeMultiple: 1,
      underlying: '',
      expired: false,
      enabled: true,
      cryptoRules: {
        step: 0.001,
        min: 0.001,
        max: 100,
        minNotional: symbol === perp ? 100 : 5,
      },
    }));
    let account;
    let opening;
    const orders = [],
      fills = [];
    await page.route('**/api/plugins/vibe-quant/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname.replace('/api/plugins/vibe-quant/', '');
      const time = Date.now() / 1000;
      let json = [];
      if (path === 'watchlist') json = pairs;
      else if (path === 'snapshot')
        json = {
          status: {
            engine: 'binance',
            state: 'syncing',
            message: 'Binance 行情采集中',
          },
          engines: ['tqsdk', 'binance'],
          quotes: pairs.map(({ symbol }) => ({ symbol, time, last: 50000 })),
          orderBooks: [],
        };
      else if (path.startsWith('market-view/') && request.method() === 'POST')
        json = {
          instrument: pairs.find(
            (i) => i.symbol === request.postDataJSON().symbol,
          ),
          engine: 'binance',
          mode: 'live',
          availableDurations: [60],
        };
      else if (path === 'product-sync')
        json = { options: [], matched: 0, ready: 0 };
      else if (path.endsWith('monitors/positions'))
        json = {
          strategies: [],
          monitors: [],
          open: [],
          history: [],
          monthly: [],
          next: null,
        };
      else if (path === 'paper-trading/groups') {
        if (request.method() === 'POST') {
          const { settings, name, credentials } = request.postDataJSON();
          assert.deepEqual(settings, { accountType: 'crypto', leverage: 5 });
          assert.deepEqual(credentials, {
            apiKey: 'fixture-api-key',
            apiSecret: 'fixture-api-secret',
          });
          account = {
            id: 'crypto-account',
            name,
            settings: {
              ...settings,
              execution: 'binance-demo',
              initialCapital: 0,
              slippageTicks: 0,
              entryFee: { mode: 'percent', value: 0 },
              exitFee: { mode: 'percent', value: 0 },
            },
          };
          json = account;
        } else
          json = {
            owner: 'market-reader',
            groups: account ? [account] : [],
            selectedGroupId: account?.id ?? null,
          };
      } else if (path.endsWith('/activity'))
        json = { latest: fills.at(-1)?.id ?? null, strategies: [] };
      else if (path.endsWith('/crypto-account/records'))
        json = paperPage(fills);
      else if (path === 'paper-trading/groups/crypto-account') json = fills;
      else if (path.endsWith('/demo'))
        json = {
          wallet: {
            spot: [{ asset: 'USDT', free: '5000', locked: '0' }],
            futures: {
              available: '2500',
              wallet: '2700',
              unrealized: '3',
              positions: [],
            },
          },
          orders: [],
        };
      else if (path === 'paper-trading/instruments') {
        assert.equal(url.searchParams.get('accountType'), 'crypto');
        const query = url.searchParams.get('q');
        json = {
          items: pairs.filter((pair) => pair.symbol.includes(query)),
          nextCursor: null,
        };
      } else if (path === 'paper-trading/marks')
        json = request.postDataJSON().symbols.map((symbol) => ({
          symbol,
          ...(symbol === request.postDataJSON().openingSymbol &&
            opening && {
              perpetualOpening: { ...opening, validUntil: time + 15 },
            }),
          price: 50000,
          buy: 50001,
          sell: 49999,
          time,
          executionTime: time,
          validUntil: time + 90,
        }));
      else if (path.endsWith('/orders')) {
        const order = request.postDataJSON();
        orders.push(order);
        json = {
          ...order,
          name: order.symbol,
          kind: 'crypto',
          multiplier: 1,
          entryId: null,
          time,
          quoteTime: time,
          price: 50000,
          entryPrice: 50000,
          fee: 0.1,
        };
        fills.push(json);
      }
      return route.fulfill({ json });
    });
    await page.goto(marketUrl + '?symbol=' + perp, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    await page.getByRole('button', { name: '模拟交易', exact: true }).click();
    const records = page.getByRole('region', { name: '模拟交易记录' });
    await records.getByRole('button', { name: '创建账户' }).click();
    const dialog = page.getByRole('dialog', { name: '创建模拟交易账户' });
    assert.match(await dialog.getByLabel('账户类型').innerText(), /加密货币/);
    await dialog.getByLabel('账户名称').fill('加密账户');
    await dialog.getByLabel('永续默认杠杆（倍）').fill('5');
    assert.equal(await dialog.getByLabel('现货买入手续费（%）').count(), 0);
    await dialog
      .getByLabel('Demo API Key', { exact: true })
      .fill('fixture-api-key');
    await dialog
      .getByLabel('Demo API Secret', { exact: true })
      .fill('fixture-api-secret');
    await dialog.getByRole('button', { name: '创建账户' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(account.settings.execution, 'binance-demo');
    await records.getByText('现货可用 USDT · 5000').waitFor();
    const ticket = records.getByRole('region', { name: '模拟下单' });
    const venues = ticket
      .getByRole('group', { name: '下单操作' })
      .getByRole('group', { name: '交易合约' });
    await venues.getByRole('button', { name: '现货交易' }).waitFor();
    assert.equal(
      await venues
        .getByRole('button', { name: '永续合约' })
        .getAttribute('aria-pressed'),
      'true',
    );
    await page
      .getByRole('button', { name: /^BTC\/USDT\s+BINANCE\.BTCUSDT\s/ })
      .click();
    await ticket.getByText(spot, { exact: true }).waitFor();
    await venues.getByRole('button', { name: '永续合约' }).click();
    await ticket.getByText(perp, { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('symbol'), spot);
    assert.equal(orders.length, 0);
    await ticket.getByRole('button', { name: '做空' }).click();
    const size = ticket.getByLabel('开仓数量（BTC）');
    const submitShort = ticket.getByRole('button', { name: '卖出开空' });
    await ticket.getByText('等待 Binance Demo 更新永续标记价格').waitFor();
    assert.equal(await size.inputValue(), '');
    assert.ok(await submitShort.isDisabled());
    opening = { markPrice: 40000, minQuantity: 0.003 };
    await ticket.getByText(/最低开仓数量 0\.003 BTC/).waitFor();
    assert.equal(await size.inputValue(), '0.003');
    opening = { markPrice: 30000, minQuantity: 0.004 };
    await ticket.getByText(/最低开仓数量 0\.004 BTC/).waitFor();
    assert.equal(await size.inputValue(), '0.004');
    await size.fill('0.002');
    await ticket.getByText('永续开仓至少需要 0.004 BTC').waitFor();
    assert.ok(await submitShort.isDisabled());
    assert.equal(orders.length, 0);
    opening = { markPrice: 40000, minQuantity: 0.003 };
    await ticket.getByText('永续开仓至少需要 0.003 BTC').waitFor();
    assert.equal(await size.inputValue(), '0.002');
    await size.fill('0.005');
    const leverage = ticket.getByLabel('杠杆（倍）');
    assert.equal(await leverage.inputValue(), '5');
    await leverage.fill('7');
    await ticket.getByRole('button', { name: '卖出开空' }).click();
    await records
      .getByRole('heading', { name: '交易 1 笔 · 当前持仓 1 项' })
      .waitFor();
    await venues.getByRole('button', { name: '现货交易' }).click();
    await ticket.getByText('USDT 现货 · 1×').waitFor();
    await venues.getByRole('button', { name: '永续合约' }).click();
    await ticket.getByRole('button', { name: '做空' }).waitFor();
    await ticket.getByRole('button', { name: '选择标的' }).click();
    await page
      .getByRole('dialog', { name: '选择交易标的' })
      .getByRole('button', { name: /BINANCE\.BTCUSDT BTC\/USDT/ })
      .click();
    await ticket.getByText('USDT 现货 · 1×').waitFor();
    assert.equal(await size.inputValue(), '0.001');
    assert.equal(await leverage.count(), 0);
    assert.equal(await ticket.getByRole('button', { name: '做空' }).count(), 0);
    await size.fill('0.003');
    await ticket.getByRole('button', { name: '买入', exact: true }).click();
    await records
      .getByRole('heading', { name: '交易 2 笔 · 当前持仓 2 项' })
      .waitFor();
    assert.deepEqual(
      orders.map(({ id, ...payload }) => {
        assert.ok(id);
        return payload;
      }),
      [
        {
          engine: 'binance',
          symbol: perp,
          quantity: 0.005,
          side: 'short',
          leverage: 7,
        },
        { engine: 'binance', symbol: spot, quantity: 0.003, side: 'long' },
      ],
    );
    await page
      .getByRole('button', { name: /ETH\/USDT.*BINANCE\.ETHUSDT/ })
      .click();
    await ticket.getByText(eth, { exact: true }).waitFor();
    await venues.getByRole('button', { name: '现货交易' }).waitFor();
    await venues
      .getByRole('button', { name: '永续合约' })
      .waitFor({ state: 'detached' });
    assert.equal(orders.length, 2);
    assert.deepEqual(errors, []);
  },
);
