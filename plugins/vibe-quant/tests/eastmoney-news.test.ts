import assert from 'node:assert/strict';
import test from 'node:test';
import type { PluginWebServices } from '@app/plugin-sdk/server';
import {
  eastmoneyFuturesNewsUrl,
  isEastmoneyFuturesNews,
} from '../news-sources.js';
import { newsSources } from '../server/news/catalog.js';
import {
  fetchEastmoneyNews,
  fetchEastmoneyArticle,
} from '../server/news/eastmoney.js';

const source = newsSources.find(({ url }) => url === eastmoneyFuturesNewsUrl)!;
const state = {
  sourceId: source.id,
  lastSuccessAt: 1,
  lastPollAt: 1,
  nextPollAt: 0,
  failures: 0,
  error: '',
  etag: '',
  lastModified: '',
  itemCount: 2,
};
const signal = new AbortController().signal;
const card = (href: string) =>
  `<a class="list" href="${href}"><div class="listCont"><div class="title">测试文章</div><div class="summary">列表摘要</div></div></a>`;
const list = (inside: string) =>
  `<html><body><div id="newsBox"><div class="listContBox">${inside}</div></div><aside>${card('/news/9.html')}</aside></body></html>`;
const cursor = (value: string) => `<div class="timestamp">${value}</div>`;
const page = (value: string) =>
  `https://qhweb.eastmoney.com/xinwen/page?timestamp=${value}`;
const url1 = source.url + '/1.html';
const url2 = source.url + '/2.html';
function transport(pages: Record<string, string>) {
  const calls: string[] = [];
  const web: PluginWebServices = {
    request: async (url) => {
      calls.push(url);
      return {
        url,
        status: Object.hasOwn(pages, url) ? 200 : 404,
        headers: {},
        body: new TextEncoder().encode(pages[url] ?? ''),
      };
    },
    fetchContent: async () => {
      throw new Error('unexpected generic reader');
    },
  };
  return { web, calls };
}

test('built-in futures source recognizes its landing page and discovers unique on-site articles', async () => {
  assert.ok(source.enabled);
  assert.equal(source.contentMode, 'page');
  assert.ok(isEastmoneyFuturesNews(source.url + '/?from=share'));
  assert.ok(!isEastmoneyFuturesNews('https://example.org/news'));
  assert.ok(!isEastmoneyFuturesNews(url1));
  const { web, calls } = transport({
    [source.url]: list(
      card(url1 + '?from=x') +
        card('/news/1.html') +
        card('https://elsewhere.test/news/5.html') +
        card('javascript:void(0)') +
        cursor('123'),
    ),
  });
  const { items } = await fetchEastmoneyNews(
    web,
    source,
    null,
    async () => {
      throw new Error('first poll');
    },
    signal,
  );
  assert.deepEqual(calls, [source.url]);
  assert.equal(items.length, 1);
  assert.deepEqual(
    [
      items[0].url,
      items[0].summary,
      items[0].contentStatus,
      items[0].publishedAt,
    ],
    [url1, '列表摘要', 'pending', null],
  );
});

test('subsequent polls follow the public scrolling cursor up to a known tail or repeated cursor', async () => {
  const { web, calls } = transport({
    [source.url]: list(card(url1) + cursor('123')),
    [page('123')]: card(url1) + card(url2) + cursor('124'),
    [page('124')]: card('/news/3.html') + cursor('124'),
  });
  const seen: string[] = [];
  const known = await fetchEastmoneyNews(
    web,
    source,
    state,
    async (id) => {
      seen.push(id);
      return seen.length === 2;
    },
    signal,
  );
  assert.deepEqual(calls, [source.url, page('123')]);
  assert.deepEqual(
    known.items.map(({ id }) => id),
    seen,
  );
  assert.deepEqual(
    known.items.map(({ url }) => url),
    [url1, url2],
  );
  calls.length = 0;
  const repeated = await fetchEastmoneyNews(
    web,
    source,
    state,
    async () => false,
    signal,
  );
  assert.equal(repeated.items.length, 3);
  assert.deepEqual(calls, [source.url, page('123'), page('124')]);
});

test('detail reader isolates the article, resolves images and parses Beijing publication time', async () => {
  const { web } = transport({
    [url1]:
      '<div class="articleCont"><div class="sourceBox"><div class="left-part"><span>2026年12月02日</span><span>19:50</span><span>来源</span></div></div><div class="article-body"><p>正文一</p><p>正文二</p><img src="/sample.png"><div class="em_adv_mods">广告</div><span hidden>隐藏</span><script>script()</script></div><div>评论</div></div>',
    [url2]:
      '<div class="articleCont"><div class="article-body"><img src="/only.png"></div></div>',
  });
  const result = await fetchEastmoneyArticle(web, url1, signal);
  assert.equal(
    result.publication?.at,
    Date.parse('2026-12-02T11:50:00Z') / 1000,
  );
  assert.equal(result.provider, 'eastmoney');
  assert.match(result.content, /正文一[\s\S]*正文二/);
  assert.match(result.content, /https:\/\/qhweb\.eastmoney\.com\/sample\.png/);
  assert.doesNotMatch(result.content, /广告|隐藏|评论|script\(\)/);
  const image = await fetchEastmoneyArticle(web, url2, signal);
  assert.match(image.content, /https:\/\/qhweb\.eastmoney\.com\/only\.png/);
  assert.equal(image.publication, null);
});

test('incomplete responses and unexpected layouts are reported as failures', async () => {
  const { web } = transport({
    [url1]: '<div class="articleCont">仅有摘要</div>',
    [source.url]: '<html></html>',
  });
  await assert.rejects(
    fetchEastmoneyNews(web, source, null, async () => false, signal),
    /EASTMONEY_LIST_MISSING/,
  );
  await assert.rejects(
    fetchEastmoneyArticle(web, url1, signal),
    /EASTMONEY_BODY_MISSING/,
  );
  await assert.rejects(
    fetchEastmoneyArticle(web, url2, signal),
    /EASTMONEY_HTTP_404/,
  );
  await assert.rejects(
    fetchEastmoneyArticle(web, 'https://example.org/story', signal),
    /INVALID_EASTMONEY_ARTICLE/,
  );
});
