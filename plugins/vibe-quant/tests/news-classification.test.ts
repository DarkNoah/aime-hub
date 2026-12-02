import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import type { PluginHttpEnv } from '@app/plugin-sdk/server';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { classifyNews } from '../server/news/classify.js';
import { NewsClassificationWorker } from '../server/news/classification-worker.js';
import { newsRoutes } from '../server/news/routes.js';
import { NewsStore } from '../server/news/store.js';
import { newsSources } from '../server/news/catalog.js';
import { parseFeed } from '../server/news/feed.js';
import { parseConfig, type QuantConfig } from '../server/config.js';
import { ProductSyncStore } from '../server/product-sync/store.js';
import {
  defaultNewsImpactThreshold,
  newsImpactCriteria,
} from '../news-types.js';

const event = {
  title: '产业动态',
  content: '正文中的独有信息：铜矿减产，电网采购增加。',
};
const products = [{ symbol: 'SHFE.CU', name: '沪铜2701' }];
const impact = {
  direction: 'bullish',
  score: 0.8,
  durationHours: 48,
  reason: '铜矿减产收紧供给。',
};
const output = {
  indexImpact: null,
  commodities: [{ ...impact, symbol: 'SHFE.CU', name: '铜' }],
  sectors: [
    {
      ...impact,
      name: '电力设备',
      score: 0.3,
      durationHours: 120,
      reason: '电网采购带动设备企业订单。',
    },
  ],
};
const passes = {
  hasMarketImpact: true,
  screeningReason: '新增减产及电网采购改变期货供给和行业订单。',
};
const unrelatedDecision = {
  hasMarketImpact: false,
  screeningReason: '正文仅复述行情，未提供新的市场驱动。',
};
function modelFor(...objects: unknown[]) {
  return new MastraLanguageModelV2Mock({
    doGenerate: objects.map((object) => ({
      content: [{ type: 'text', text: JSON.stringify(object) }],
      finishReason: 'stop' as const,
      usage: { inputTokens: 25, outputTokens: 50, totalTokens: 75 },
      warnings: [],
    })),
  });
}
test('Mastra reads the body and returns separate, bounded estimates per product and CSI 1000 sector', async () => {
  const model = modelFor(passes, output);
  const results = await classifyNews(
    model,
    event,
    defaultNewsImpactThreshold,
    async () => products,
    AbortSignal.timeout(5000),
  );
  assert.equal(model.doGenerateCalls.length, 2);
  assert.equal(results.hasMarketImpact, true);
  assert.match(
    JSON.stringify(model.doGenerateCalls[0].prompt),
    /正文中的独有信息/,
  );
  assert.deepEqual(
    results.impacts.map((i) => [
      i.kind,
      i.symbol,
      i.target,
      i.score,
      i.durationHours,
    ]),
    [
      ['commodity', 'SHFE.CU', '沪铜', 0.8, 48],
      ['csi1000', 'SSE.000852', '电力设备', 0.3, 120],
    ],
  );
  assert.deepEqual(
    await classifyNews(
      modelFor(passes, { indexImpact: null, commodities: [], sectors: [] }),
      event,
      defaultNewsImpactThreshold,
      async () => [],
      AbortSignal.timeout(5000),
    ),
    { ...passes, impacts: [] },
  );
  for (const invalid of [
    { score: 1.01 },
    { symbol: 'SHFE.UNKNOWN' },
    { durationHours: 0 },
  ]) {
    await assert.rejects(
      classifyNews(
        modelFor(passes, {
          ...output,
          commodities: [{ ...output.commodities[0], ...invalid }],
        }),
        event,
        defaultNewsImpactThreshold,
        async () => products,
        AbortSignal.timeout(5000),
      ),
    );
  }
});

test('index-wide and non-directional effects retain their target without inventing a sector or price estimate', async () => {
  for (const indexImpact of [
    impact,
    {
      direction: 'uncertain',
      reason: '流动性机制已变化，供需冲击方向相反。',
      score: null,
      durationHours: null,
    },
  ]) {
    const assessment = await classifyNews(
      modelFor(passes, { indexImpact, commodities: [], sectors: [] }),
      event,
      'significant',
      async () => products,
      AbortSignal.timeout(5000),
    );
    assert.deepEqual(assessment.impacts, [
      {
        ...indexImpact,
        kind: 'csi1000_index',
        symbol: 'SSE.000852',
        target: '中证 1000 整体',
      },
    ]);
  }
});

test('below-threshold news records the basis without reading the catalog or generating targets', async () => {
  const model = modelFor(unrelatedDecision, { evidence: null });
  let catalogReads = 0;
  const load = async () => {
    catalogReads++;
    return products;
  };
  const decision = await classifyNews(
    model,
    event,
    'major',
    load,
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(decision, { ...unrelatedDecision, impacts: [] });
  assert.equal(catalogReads, 0);
  assert.equal(model.doGenerateCalls.length, 2);
  assert.ok(
    JSON.stringify(model.doGenerateCalls[0].prompt).includes(
      newsImpactCriteria.major.description,
    ),
  );
  await assert.rejects(
    classifyNews(modelFor({}), event, 'major', load, AbortSignal.timeout(5000)),
  );
  assert.equal(catalogReads, 0);
});

test('evidence review can recover a missed event only from text in the body', async () => {
  const evidence = {
    quote: '铜矿减产',
    reason: '矿山确认减产，直接收紧铜供应。',
  };
  const run = (quote: string) =>
    classifyNews(
      modelFor(unrelatedDecision, { evidence: { ...evidence, quote } }, output),
      event,
      'significant',
      async () => products,
      AbortSignal.timeout(5000),
    );
  const recovered = await run(evidence.quote);
  assert.ok(recovered.hasMarketImpact && recovered.impacts.length === 2);
  assert.equal(recovered.screeningReason, evidence.reason);
  await assert.rejects(run('未报道的政策'), /QUOTE_MISMATCH/);
});

test('only admins can enable classification and an enabled text model is required', async () => {
  let saves = 0;
  const store = {
    classification: {
      configure: async (settings: { impactThreshold?: string }) => {
        saves++;
        return settings.impactThreshold ?? defaultNewsImpactThreshold;
      },
    },
  } as unknown as NewsStore;
  const app = new Hono<PluginHttpEnv>();
  app.use('*', async (c, next) => {
    c.set('isAdmin', c.req.header('admin') === '1');
    await next();
  });
  app.route(
    '/news',
    newsRoutes(() => ({
      store,
      config: {} as QuantConfig,
      resolveTextModel: async (ref: string) =>
        ref === 'valid/model' ? modelFor(output) : null,
    })),
  );
  async function put(
    enabled: boolean,
    model: string | null,
    admin = true,
    impactThreshold?: string,
  ) {
    return (
      await app.request('/news/classification', {
        method: 'PUT',
        headers: { admin: admin ? '1' : '0' },
        body: JSON.stringify({ enabled, model, impactThreshold }),
      })
    ).status;
  }
  assert.equal(await put(true, 'valid/model', false), 403);
  assert.equal(await put(true, null), 400);
  assert.equal(await put(true, 'disabled/model'), 400);
  assert.equal(await put(true, 'valid/model', true, 'invalid'), 400);
  assert.equal(await put(true, 'valid/model'), 200);
  assert.equal(await put(false, 'disabled/model', true, 'major'), 200);
  assert.equal(saves, 2);
});

test(
  'ClickHouse claims only complete bodies, fences stale work, keeps unrelated decisions and isolates host models',
  { skip: process.env.QUANT_INTEGRATION !== '1' },
  async (t) => {
    const db = 'news_class_test_' + randomUUID().replaceAll('-', '');
    const config = parseConfig({
      engine: 'tdx',
      tdxServers: '192.0.2.1:7709',
      clickhouseUrl: 'http://127.0.0.1:18124',
      clickhouseDatabase: db,
      newsDatabase: db,
      clickhouseUser: 'test',
      clickhousePassword: 'test-only-local',
      maxSubscriptions: 10,
      beforeOpenMinutes: 5,
      afterCloseMinutes: 10,
      flushSeconds: 1,
      pollSeconds: 5,
      historyBars: 100,
    });
    const store = new NewsStore(config, 'host-a');
    const source = newsSources[0];
    t.after(() => store.request('DROP DATABASE IF EXISTS ' + db));
    await store.initialize([source]);
    await store.request(`CREATE TABLE ${store.table('quant_instruments')} (engine String, symbol String, metadata String, version UInt64)
    ENGINE = ReplacingMergeTree(version) ORDER BY (engine, symbol)`);
    await store.request(
      `INSERT INTO ${store.table('quant_instruments')} FORMAT JSONEachRow`,
      {},
      ['SHFE.cu2701', 'CFFEX.IM2701', 'DCE.a2501']
        .map((symbol, i) =>
          JSON.stringify({
            engine: 'tqsdk',
            symbol,
            version: 1,
            metadata: JSON.stringify({
              kind: 'future',
              name: ['沪铜2701', '中证1000', '豆一2501'][i],
              expired: i === 2,
            }),
          }),
        )
        .join('\n'),
    );
    assert.deepEqual(
      await new ProductSyncStore(config).commodityProducts(),
      products,
    );
    const settings = store.classification;
    assert.equal((await settings.settings()).enabled, false);
    await store.acquire('collector');
    const [article] = parseFeed(
      '<rss><channel><item><title>标题</title><link>https://example.org/article</link></item></channel></rss>',
      source,
    );
    await store.discover([article], 'collector');
    const enabled = { enabled: true, model: 'provider/model' };
    await settings.configure(enabled);
    const initial = await settings.settings();
    assert.equal(initial.impactThreshold, defaultNewsImpactThreshold);
    assert.equal(await settings.claim(initial), null);
    const ready = {
      ...article,
      contentStatus: 'ready' as const,
      contentFetchedAt: 1,
      content: event.content,
    };
    await store.saveContent(ready, 'collector');
    // A completed row from before screening still needs a real materiality decision.
    await store.request(
      `INSERT INTO ${store.table('news_classifications')}
      (serviceId, id, bodyAt, status, impacts, version)
      SELECT 'host-a', {id:String}, 1, 'ready', '[]', 1`,
      { id: article.id },
    );
    assert.equal((await store.article(article.id))?.classification, null);
    const jobs = await Promise.all([
      settings.claim(initial),
      settings.claim(initial),
    ]);
    const [job] = jobs.filter((j) => j !== null);
    assert.equal(jobs.filter(Boolean).length, 1);
    assert.equal(job.content, event.content);
    await settings.configure({ enabled: false, model: null });
    await settings.finish(job, initial.revision, {
      hasMarketImpact: false,
      impacts: [],
    });
    assert.notEqual(
      (await store.article(article.id))?.classification?.status,
      'ready',
    );
    await settings.configure(enabled);
    const worker = new NewsClassificationWorker(
      settings,
      async () => modelFor(passes, output),
      async () => products,
    );
    assert.equal(await worker.processOne(AbortSignal.timeout(5000)), true);
    const result = (await store.list({ limit: 1 })).items[0].classification;
    assert.ok(result?.status === 'ready' && result.impacts.length === 2);
    assert.deepEqual((await store.article(article.id))?.classification, result);
    assert.equal(await worker.processOne(AbortSignal.timeout(5000)), false);
    const otherHost = new NewsStore(config, 'host-b');
    assert.equal((await otherHost.article(article.id))?.classification, null);
    assert.equal((await otherHost.classification.settings()).enabled, false);
    const saved = await store.article(article.id);
    assert.ok(saved);
    await store.saveContent({ ...saved, contentFetchedAt: 2 }, 'collector');
    assert.equal((await store.article(article.id))?.classification, null);
    const current = await settings.settings();
    const changed = await settings.claim(current);
    assert.ok(changed);
    await settings.finish(changed, current.revision, null);
    assert.deepEqual((await store.article(article.id))?.classification, {
      status: 'failed',
    });
    assert.equal(await settings.claim(current), null);
    await settings.configure({ ...enabled, impactThreshold: 'major' });
    assert.equal(await settings.configure(enabled), 'major');
    assert.equal((await store.article(article.id))?.classification, null);
    const unrelated = new NewsClassificationWorker(
      settings,
      async () => modelFor(unrelatedDecision, { evidence: null }),
      async () => {
        throw new Error('Unexpected catalog read');
      },
    );
    assert.equal(await unrelated.processOne(AbortSignal.timeout(5000)), true);
    assert.deepEqual((await store.article(article.id))?.classification, {
      status: 'ready',
      ...unrelatedDecision,
      impactThreshold: 'major',
      impacts: [],
    });
    assert.equal(await unrelated.processOne(AbortSignal.timeout(5000)), false);
    await settings.configure({ ...enabled, impactThreshold: 'significant' });
    assert.equal((await store.article(article.id))?.classification, null);
    assert.equal(await worker.processOne(AbortSignal.timeout(5000)), true);
    assert.deepEqual((await store.article(article.id))?.classification, result);
    const second = { ...ready, id: 'c'.repeat(64), content: '另一条完整正文' };
    await store.discover([second], 'collector');
    await store.request(
      `INSERT INTO ${store.table('news_classifications')} SELECT * REPLACE (1 AS ruleVersion, version+1 AS version) FROM ${store.table('news_classifications')} FINAL WHERE serviceId='host-a' AND id={id:String}`,
      { id: article.id },
    );
    assert.equal(await worker.processOne(AbortSignal.timeout(5000), []), false);
    assert.equal(
      await worker.processOne(AbortSignal.timeout(5000), [article.id]),
      true,
    );
    assert.equal(
      await worker.processOne(AbortSignal.timeout(5000), [article.id]),
      false,
    );
    const next = await settings.claim(await settings.settings());
    assert.equal(next?.id, second.id);
    assert.equal(next?.content, second.content);
  },
);
