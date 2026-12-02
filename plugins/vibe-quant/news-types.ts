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
      '正文有可信的新事实及明确传导机制，足以影响境内具体商品期货、中证 1000 整体或其相关行业。',
  },
  significant: {
    label: '显著影响',
    description:
      '政策工具、覆盖范围、规模、时效或关键环节变化，有充分依据对具体商品期货或中证 1000 的定价、流动性、风险溢价或行业盈利产生显著影响。',
  },
  major: {
    label: '重大冲击',
    description:
      '事件足以改变市场格局，例如系统性流动性冲击、重大市场制度调整、关键供应链大范围中断。需有市场范围或关键环节受影响的事实。',
  },
} satisfies Record<NewsImpactThreshold, { label: string; description: string }>;
export type NewsClassificationSettings = {
  enabled: boolean;
  model: string | null;
  impactThreshold: NewsImpactThreshold;
};
export type NewsImpact = {
  kind: 'commodity' | 'csi1000' | 'csi1000_index';
  target: string;
  symbol: string;
  catalogVerified?: boolean;
  reason: string;
} & (
  | { direction: 'bullish' | 'bearish'; score: number; durationHours: number }
  | { direction: 'uncertain'; score: null; durationHours: null }
);
export type NewsImpactAssessment = { screeningReason?: string } & (
  | { hasMarketImpact: false; impacts: [] }
  | { hasMarketImpact: true; impacts: NewsImpact[] }
);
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
