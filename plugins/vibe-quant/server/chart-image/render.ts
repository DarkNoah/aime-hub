import { createRequire } from 'node:module';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import type { ChartImageData } from '../../chart-image.js';

declare global {
  interface Window {
    MarketChart: { render: (data: ChartImageData) => Promise<string[]> };
  }
}

let bundle: { root: string; script: string } | undefined;

async function chartScript(root: string) {
  if (bundle?.root === root) return bundle.script;
  // Resolve from the installed plugin even when the host server is bundled.
  const require = createRequire(join(root, 'package.json'));
  const { build } = require('esbuild') as typeof import('esbuild');
  const script = await build({
    entryPoints: [join(root, 'web/chart-image.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'MarketChart',
    platform: 'browser',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  bundle = { root, script: script.outputFiles[0].text };
  return bundle.script;
}

export async function renderChartImage(
  root: string,
  data: ChartImageData,
  cancellation: AbortSignal,
) {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(30_000)]);
  signal.throwIfAborted();
  const script = await chartScript(root);
  signal.throwIfAborted();
  const browser = await chromium.launch({ headless: true, timeout: 15000 });
  const close = () => {
    void browser.close().catch(() => {});
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
      locale: 'zh-CN',
    });
    await page.addScriptTag({ content: script });
    const warnings = await page.evaluate(
      (input) => window.MarketChart.render(input),
      data,
    );
    const png = await page.locator('main').screenshot({ timeout: 15000 });
    return { png, warnings };
  } finally {
    signal.removeEventListener('abort', close);
    await browser.close();
  }
}
