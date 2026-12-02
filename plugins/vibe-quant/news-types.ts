export type NewsIndustry = { key: string; name: string };
export type NewsSource = {
  id: string;
  name: string;
  industry: string;
  url: string;
  enabled: boolean;
  contentMode: 'page' | 'feed';
  failureCount: number;
  lastError: string;
  autoDisabled: boolean;
};
export type NewsSourceState = {
  sourceId: string;
  lastPollAt: number;
  lastSuccessAt: number;
  nextPollAt: number;
  failures: number;
  error: string;
  etag: string;
  lastModified: string;
  itemCount: number;
};
export type NewsSourceView = NewsSource & { state: NewsSourceState | null };
export const newsImpactThresholds = [
  'material',
  'significant',
  'major',
] as const;
export type NewsImpactThreshold = (typeof newsImpactThresholds)[number];
export const defaultNewsImpactThreshold: NewsImpactThreshold = 'significant';
export const newsImpactCriteria = {
  material: {
    label: '明确影响',
    description:
      '有具体事实表明，事件足以改变一个期货品种的供需或通过一个行业影响中证 1000。',
  },
  significant: {
    label: '显著影响',
    description:
      '正文有规模、覆盖范围或持续时间的依据，足以明显改变期货供需、成本或中证 1000 相关行业的盈利预期。',
  },
  major: {
    label: '重大冲击',
    description:
      '仅纳入足以改变市场格局的事件，如关键产能大范围中断或实质改变行业盈利的重大政策落地。',
  },
} satisfies Record<NewsImpactThreshold, { label: string; description: string }>;
export type NewsClassificationSettings = {
  enabled: boolean;
  model: string | null;
  impactThreshold: NewsImpactThreshold;
};
export type NewsImpact = {
  kind: 'commodity' | 'csi1000';
  target: string;
  symbol: string;
  catalogVerified?: boolean;
  direction: 'bullish' | 'bearish';
  score: number;
  durationHours: number;
  reason: string;
};
export type NewsImpactAssessment =
  | { hasMarketImpact: false; impacts: [] }
  | { hasMarketImpact: true; impacts: NewsImpact[] };
export type NewsClassification =
  | ({
      status: 'ready';
      impactThreshold: NewsImpactThreshold;
    } & NewsImpactAssessment)
  | { status: 'processing' | 'failed' };
export type NewsArticle = {
  id: string;
  sourceId: string;
  sourceName: string;
  industry: string;
  url: string;
  title: string;
  summary: string;
  publishedAt: number | null;
  publishedRaw: string;
  discoveredAt: number;
  sortAt: number;
  content: string;
  contentStatus: 'pending' | 'ready' | 'failed';
  contentFetchedAt: number | null;
  contentUrl: string;
  contentProvider: string;
  contentTruncated: boolean;
  contentError: string;
  attempts: number;
  nextRetryAt: number;
};
export type NewsSummary = Omit<NewsArticle, 'content' | 'publishedRaw'>;
export type Classified<T> = T & { classification: NewsClassification | null };
export type NewsPage = {
  items: Classified<NewsSummary>[];
  nextCursor: string | null;
};
export type NewsOverview = {
  industries: NewsIndustry[];
  sources: NewsSourceView[];
  canManage: boolean;
  classification: NewsClassificationSettings;
  enabled: boolean;
  pollSeconds: number;
  collector: { active: boolean; heartbeatAt: number | null };
  counts: { total: number; ready: number; pending: number; failed: number };
};
