import { createHash } from 'node:crypto';
import type { NewsArticle, NewsSource } from '../../news-types.js';

export function discoveredArticle(
  source: NewsSource,
  now: number,
  fields: Pick<NewsArticle, 'url' | 'title' | 'summary'> &
    Partial<Pick<NewsArticle, 'publishedAt' | 'publishedRaw' | 'content'>>,
): NewsArticle {
  return {
    id: createHash('sha256')
      .update(`${source.id}\n${fields.url}`)
      .digest('hex'),
    sourceId: source.id,
    sourceName: source.name,
    industry: source.industry,
    discoveredAt: now,
    sortAt: fields.publishedAt ?? now,
    publishedAt: null,
    publishedRaw: '',
    content: '',
    contentStatus: 'pending',
    contentFetchedAt: null,
    contentUrl: '',
    contentProvider: '',
    contentTruncated: false,
    contentError: '',
    attempts: 0,
    nextRetryAt: 0,
    ...fields,
  };
}
