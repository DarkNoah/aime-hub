import { Badge } from '@app/plugin-ui';
import type {
  NewsClassification,
  NewsClassificationSettings,
} from '../../news-types';

function duration(hours: number) {
  const format = (value: number) =>
    value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  if (hours < 1) return format(hours * 60) + ' 分钟';
  return hours >= 24 ? format(hours / 24) + ' 天' : format(hours) + ' 小时';
}

export function MarketImpact({
  classification,
  settings,
  compact = false,
}: {
  classification: NewsClassification | null;
  settings?: NewsClassificationSettings;
  compact?: boolean;
}) {
  if (
    classification?.status !== 'ready' ||
    classification.impactThreshold !== settings?.impactThreshold
  ) {
    if (!settings?.enabled) return null;
    return (
      <Badge variant="outline">
        {classification?.status === 'failed'
          ? '分类待重试'
          : classification?.status === 'processing'
            ? '正在分类'
            : '等待分类'}
      </Badge>
    );
  }
  const basis = !compact && classification.screeningReason && (
    <p className="text-sm text-muted-foreground">
      {classification.screeningReason}
    </p>
  );
  if (!classification.impacts.length)
    return (
      <div className="space-y-1">
        <Badge variant="secondary">
          {classification.hasMarketImpact ? '有市场影响 · 方向未明' : '不相关'}
        </Badge>
        {basis}
      </div>
    );
  return (
    <div
      className={
        compact
          ? 'flex flex-wrap gap-1.5'
          : 'space-y-3 rounded-lg border bg-muted/15 p-4'
      }
    >
      {!compact && <h3 className="text-sm font-semibold">预计市场影响</h3>}
      {basis}
      {classification.impacts.map((impact) => {
        const bullish = impact.direction === 'bullish';
        const target =
          impact.kind === 'csi1000'
            ? '中证 1000 · ' + impact.target
            : impact.target;
        const tag = (
          <Badge
            variant="outline"
            className={
              impact.direction === 'uncertain'
                ? undefined
                : bullish
                  ? 'border-rose-500/30 text-rose-700 dark:text-rose-300'
                  : 'border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
            }
          >
            {compact ? target + ' · ' : ''}
            {impact.direction === 'uncertain'
              ? '方向未明'
              : bullish
                ? '利多'
                : '利空'}
          </Badge>
        );
        const key =
          impact.kind +
          ':' +
          (impact.kind === 'commodity' ? impact.symbol : impact.target);
        if (compact) return <span key={key}>{tag}</span>;
        return (
          <div key={key} className="space-y-1.5 border-t pt-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <strong className="font-medium">{target}</strong>
              <span className="text-xs text-muted-foreground">
                {impact.symbol}
                {impact.catalogVerified === false && ' · 品种代码待核实'}
              </span>
              {tag}
            </div>
            {impact.direction !== 'uncertain' && (
              <p className="text-xs text-muted-foreground">
                影响强度{' '}
                {impact.score.toLocaleString('zh-CN', {
                  maximumFractionDigits: 3,
                })}{' '}
                / 1.0 · 预计持续 {duration(impact.durationHours)}
              </p>
            )}
            <p className="text-sm leading-relaxed">{impact.reason}</p>
          </div>
        );
      })}
    </div>
  );
}
