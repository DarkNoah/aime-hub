import { createHash } from 'node:crypto';
import catalog from './sources.json' with { type: 'json' };
import type { NewsSource } from '../../news-types.js';
import { eastmoneyFuturesNewsUrl } from '../../news-sources.js';

export const newsIndustries = catalog.industries;
export const newsSources: NewsSource[] = [
  ...catalog.sources,
  { name: '东方财富期货资讯', url: eastmoneyFuturesNewsUrl, hint: 'macro' },
].map((source) => ({
  id: createHash('sha256').update(source.url).digest('hex').slice(0, 24),
  name: source.name,
  industry: source.hint,
  url: source.url,
  enabled: true,
  contentMode: 'page',
  failureCount: 0,
  lastError: '',
  autoDisabled: false,
}));
