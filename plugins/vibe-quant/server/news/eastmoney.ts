import { parseHTML } from 'linkedom';
import type { PluginWebServices } from '@app/plugin-sdk/server';
import type {
  NewsArticle,
  NewsSource,
  NewsSourceState,
} from '../../news-types.js';
import { eastmoneyFuturesNewsUrl } from '../../news-sources.js';
import { discoveredArticle } from './article-record.js';
import { feedContent } from './feed-content.js';

const origin = new URL(eastmoneyFuturesNewsUrl).origin;
const maxArticles = 200;

export function eastmoneyArticleLink(href: string) {
  if (!URL.canParse(href, eastmoneyFuturesNewsUrl)) return null;
  const url = new URL(href, eastmoneyFuturesNewsUrl);
  return url.origin === origin &&
    !url.username &&
    !url.password &&
    /^\/news\/\d+\.html$/.test(url.pathname)
    ? origin + url.pathname
    : null;
}

async function readHtml(
  web: PluginWebServices,
  url: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const response = await web.request(url, {
    signal,
    maxBytes: 4_000_000,
    headers: { Accept: 'text/html' },
  });
  signal.throwIfAborted();
  if (response.status !== 200)
    throw new Error('EASTMONEY_HTTP_' + response.status);
  return new TextDecoder().decode(response.body);
}

export async function fetchEastmoneyNews(
  web: PluginWebServices,
  source: NewsSource,
  state: NewsSourceState | null,
  isArchived: (id: string) => Promise<boolean>,
  abortSignal: AbortSignal,
) {
  const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(30_000)]);
  const items = new Map<string, NewsArticle>();
  const now = Date.now() / 1000;
  let url = eastmoneyFuturesNewsUrl;
  const cursors = new Set<string>();
  // The public landing page contains 50 recent articles. Follow its scroll cursor
  // on subsequent polls only if the tail hasn't reached the archive.
  for (let page = 0; page < 9; page++) {
    const html = await readHtml(web, url, signal);
    if (page && !html.trim()) break;
    const { document } = parseHTML(
      page ? '<html><body>' + html + '</body></html>' : html,
    );
    const root = page
      ? document.body
      : document.querySelector('#newsBox .listContBox');
    if (!root) throw new Error('EASTMONEY_LIST_MISSING');
    const cards = root.querySelectorAll('a.list[href]');
    let last: NewsArticle | undefined;
    for (const card of cards) {
      const href = eastmoneyArticleLink(card.getAttribute('href') ?? '');
      const title = card.querySelector('.listCont .title')?.textContent.trim();
      if (!href || !title) continue;
      last = discoveredArticle(source, now, {
        url: href,
        title: title.slice(0, 2000),
        summary:
          card
            .querySelector('.listCont .summary')
            ?.textContent.trim()
            .slice(0, 4000) ?? '',
      });
      items.set(last.id, last);
      if (items.size >= maxArticles) break;
    }
    if (!last) throw new Error('EASTMONEY_LIST_MISSING');
    const cursor = [...root.querySelectorAll('.timestamp')]
      .at(-1)
      ?.textContent.trim();
    if (
      !state?.lastSuccessAt ||
      items.size >= maxArticles ||
      !cursor ||
      !/^\d{1,24}$/.test(cursor) ||
      cursors.has(cursor) ||
      (await isArchived(last.id))
    )
      break;
    cursors.add(cursor);
    url = origin + '/xinwen/page?timestamp=' + cursor;
  }
  signal.throwIfAborted();
  return { items: [...items.values()], etag: '', lastModified: '' };
}

export async function fetchEastmoneyArticle(
  web: PluginWebServices,
  url: string,
  signal: AbortSignal,
) {
  const link = eastmoneyArticleLink(url);
  if (!link) throw new Error('INVALID_EASTMONEY_ARTICLE');
  const { document } = parseHTML(await readHtml(web, link, signal));
  const section = document.querySelector('.articleCont');
  const body = section?.querySelector('.article-body');
  if (!section || !body) throw new Error('EASTMONEY_BODY_MISSING');
  body
    .querySelectorAll(
      '.em_adv_mods, [hidden], [style*="display:none"], [style*="display: none"]',
    )
    .forEach((node) => node.remove());
  const content = await feedContent(body.innerHTML, link);
  signal.throwIfAborted();
  if (!content) throw new Error('EASTMONEY_BODY_MISSING');
  const spans = section.querySelectorAll('.sourceBox .left-part span');
  const raw = [spans[0]?.textContent.trim(), spans[1]?.textContent.trim()]
    .filter(Boolean)
    .join(' ');
  const date = /^(\d{4})年(\d{2})月(\d{2})日\s+(\d{2}:\d{2}(?::\d{2})?)$/.exec(
    raw,
  );
  const at = date
    ? Date.parse(`${date[1]}-${date[2]}-${date[3]}T${date[4]}+08:00`) / 1000
    : NaN;
  return {
    ok: true,
    url: link,
    provider: 'eastmoney',
    content,
    truncated: false,
    publication: Number.isFinite(at) ? { at, raw } : null,
  };
}
