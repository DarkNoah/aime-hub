import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BarChart3, Info, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { type UsageQuery, type UsageSummary } from '@aime/shared/usage';
import { api } from '@/lib/rpc';
import { PageHeader } from '@/components/page-header';
import { LoadingState } from '@/components/loading-state';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { UsageFilters } from './filters';
import { UsageCharts } from './charts';
import { TokenValue } from './token-value';
import { UsageHeatmap } from './heatmap';
import { UsageBreakdown } from './breakdown';
import { UsageRecords } from './records';
import { dateRange } from './format';

function initialQuery(): UsageQuery {
  const timezone =
    Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  return { ...dateRange(30, timezone), timezone };
}

export function AdminUsagePage() {
  const { t, i18n } = useTranslation();
  const [query, setQuery] = useState(initialQuery);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    queryKey: string;
    data?: UsageSummary;
    error?: boolean;
  }>();
  const queryKey = JSON.stringify(query);
  const key = `${queryKey}:${revision}`;
  const loading = result?.key !== key;
  const data = result?.queryKey === queryKey ? result.data : undefined;
  const number = new Intl.NumberFormat(i18n.language);
  useEffect(() => {
    const controller = new AbortController();
    void api.usage.summary({ query }, { signal: controller.signal }).then(
      (data) => {
        if (!controller.signal.aborted) setResult({ key, queryKey, data });
      },
      () => {
        if (!controller.signal.aborted) {
          setResult({ key, queryKey, error: true });
          toast.error(t('usage.loadError'));
        }
      },
    );
    return () => controller.abort();
  }, [key, queryKey, query, t]);

  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        title={t('nav.usage')}
        description={t('usage.description')}
        actions={
          <Button
            variant="outline"
            disabled={loading}
            onClick={() => setRevision((value) => value + 1)}
          >
            <RefreshCw
              className={loading ? 'motion-safe:animate-spin' : undefined}
            />
            {t('usage.refresh')}
          </Button>
        }
      />
      <UsageFilters
        query={query}
        data={data}
        onApply={setQuery}
        onReset={() => setQuery(initialQuery())}
      />
      {!loading && result?.error ? (
        <div
          role="alert"
          className="flex items-center gap-3 rounded-lg border border-destructive/25 p-5 text-sm text-destructive"
        >
          {t('usage.loadError')}
          <Button
            variant="outline"
            onClick={() => setRevision((value) => value + 1)}
          >
            {t('requestLogs.retry')}
          </Button>
        </div>
      ) : !data ? (
        <LoadingState />
      ) : (
        <div className="space-y-6" aria-busy={loading}>
          <section
            className="@container rounded-xl border bg-card"
            aria-label={t('usage.summary')}
          >
            <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-t-xl bg-border @3xl:grid-cols-4">
              {(
                [
                  'totalTokens',
                  'inputTokens',
                  'outputTokens',
                  'requests',
                ] as const
              ).map((field) => (
                <div key={field} className="min-w-0 bg-card p-3 @lg:p-5">
                  <dt className="text-sm text-muted-foreground">
                    {t(`usage.${field}`)}
                  </dt>
                  <dd className="mt-1.5 text-lg font-semibold wrap-anywhere tabular-nums @lg:text-xl @5xl:text-2xl">
                    {field === 'requests' ? (
                      number.format(data.totals.requests)
                    ) : (
                      <TokenValue value={data.totals[field]} />
                    )}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t px-3 py-3 @lg:px-5 text-xs text-muted-foreground">
              {(
                [
                  'cachedInputTokens',
                  'cacheCreationInputTokens',
                  'reasoningTokens',
                ] as const
              ).map((field) => (
                <span key={field}>
                  {t(`usage.${field}`)}{' '}
                  <strong className="font-medium text-foreground tabular-nums">
                    <TokenValue value={data.totals[field]} />
                  </strong>
                </span>
              ))}
              <span>
                {t('usage.coverage', {
                  known: number.format(data.totals.reportedRequests),
                  total: number.format(data.totals.requests),
                })}
              </span>
              <Popover>
                <PopoverTrigger asChild>
                  <Button size="xs" variant="ghost" className="sm:ml-auto">
                    <Info />
                    {t('usage.scope')}
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  className="max-w-[calc(100vw-2rem)] space-y-2 text-xs leading-5"
                  align="end"
                >
                  <p>{t('usage.scopeHint')}</p>
                  <p>{t('usage.tokenHint')}</p>
                </PopoverContent>
              </Popover>
            </div>
          </section>
          {!data.totals.requests ? (
            <div className="rounded-xl border border-dashed px-6 py-12 text-center">
              <BarChart3 className="mx-auto mb-3 size-7 text-muted-foreground" />
              <h2 className="font-medium">{t('usage.empty')}</h2>
              <p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-muted-foreground">
                {t('usage.emptyHint')}
              </p>
            </div>
          ) : (
            <>
              <UsageCharts data={data} query={query} />
              <UsageBreakdown
                data={data}
                onFilter={(patch) => setQuery({ ...query, ...patch })}
              />
            </>
          )}
        </div>
      )}
      <UsageHeatmap
        key={query.to.slice(0, 7)}
        query={query}
        revision={revision}
      />
      <UsageRecords key={queryKey} query={query} revision={revision} />
    </div>
  );
}
