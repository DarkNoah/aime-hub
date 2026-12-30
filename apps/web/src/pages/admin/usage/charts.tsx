import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pin, X } from 'lucide-react';
import type { UsageSummary, UsageQuery, UsageTotals } from '@aime/shared/usage';
import { Button } from '@/components/ui/button';
import { ButtonGroup } from '@/components/ui/button-group';
import { ScrollArea, ScrollBar } from '@/components/ui/scroll-area';
import { compactTokens } from './format';
import { TokenValue } from './token-value';
import {
  buildTrend,
  shareFormatter,
  trendScale,
  type TrendEntry,
} from './trend';

type Day = ReturnType<typeof buildTrend>['days'][number];

const Stack = memo(function Stack({
  day,
  max,
  highlighted,
  onHover,
}: {
  day: Day;
  max: number;
  highlighted: string | null;
  onHover: (entry?: TrendEntry) => void;
}) {
  if (!day.totalTokens) {
    return <span className="h-px w-full bg-muted-foreground/30" />;
  }
  return (
    <span
      aria-hidden="true"
      className="flex min-h-px w-full max-w-16 flex-col-reverse overflow-hidden rounded-t-sm"
      style={{ height: `${(day.totalTokens / max) * 100}%` }}
      onPointerLeave={() => onHover()}
    >
      {day.users.map((user) => (
        <span
          key={user.id}
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse') onHover(user);
          }}
          className="motion-safe:transition-opacity"
          style={{
            backgroundColor: user.color,
            flex: user.tokens,
            opacity: highlighted && highlighted !== user.id ? 0.2 : 1,
          }}
        />
      ))}
    </span>
  );
});

function TrendDetails({
  day,
  totals,
  users,
  pinned,
  onClear,
  highlighted,
  onHighlight,
}: {
  day?: Day;
  totals: UsageTotals;
  users: TrendEntry[];
  pinned: boolean;
  onClear: () => void;
  highlighted: string | null;
  onHighlight: (id: string | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const number = new Intl.NumberFormat(i18n.language);
  const share = shareFormatter(i18n.language);
  const stats = day ?? totals;
  const entries = day?.users ?? users;
  return (
    <div className="min-w-0 border-t pt-4 text-xs tabular-nums @3xl:border-t-0 @3xl:border-l @3xl:pt-0 @3xl:pl-5">
      <div className="flex min-h-7 items-center gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-medium">
          {pinned && (
            <Pin aria-hidden="true" className="size-3.5 text-primary" />
          )}
          {day?.date ?? t('usage.periodTotal')}
        </h3>
        {pinned && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('usage.clearDay')}
            onClick={onClear}
          >
            <X />
          </Button>
        )}
        <span className="ml-auto font-medium">
          <TokenValue value={stats.totalTokens} /> tokens
        </span>
      </div>
      <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
        <span title={number.format(stats.inputTokens)}>
          {t('usage.input', { value: compactTokens(stats.inputTokens) })}
        </span>
        <span title={number.format(stats.outputTokens)}>
          {t('usage.output', { value: compactTokens(stats.outputTokens) })}
        </span>
        <span>{t('usage.stepsCount', { count: stats.requests })}</span>
      </p>
      {stats.reportedRequests < stats.requests && (
        <p className="mt-1 text-muted-foreground">
          {t('usage.coverage', {
            known: stats.reportedRequests,
            total: stats.requests,
          })}
        </p>
      )}
      <div className="mt-3 flex items-center gap-2 border-b px-2 pb-2 text-muted-foreground">
        <span className="flex-1">
          {t('usage.user')} ({number.format(entries.length)})
        </span>
        <span>{t('usage.totalTokens')}</span>
        <span className="w-14 text-right">{t('usage.share')}</span>
      </div>
      <ScrollArea
        key={day?.date ?? 'period'}
        type="auto"
        className="mt-1"
        viewportProps={{ className: 'max-h-48 [&>div]:block! [&>div]:pr-1' }}
      >
        {entries.map((user) => (
          <button
            type="button"
            key={user.id}
            title={user.label}
            aria-pressed={highlighted === user.id}
            aria-label={t('usage.highlightUser', {
              name: user.label,
              value: number.format(user.tokens),
              share: share(user.tokens, stats.totalTokens),
            })}
            onClick={() =>
              onHighlight(highlighted === user.id ? null : user.id)
            }
            className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-accent aria-pressed:font-medium"
          >
            <span
              className="size-2.5 shrink-0 rounded-[3px]"
              style={{ backgroundColor: user.color }}
            />
            <span className="flex-1 truncate">{user.label}</span>
            <TokenValue value={user.tokens} />
            <span className="w-14 text-right text-muted-foreground">
              {share(user.tokens, stats.totalTokens)}
            </span>
          </button>
        ))}
        {!entries.length && (
          <p className="py-5 text-center text-muted-foreground">
            {t(
              !stats.requests
                ? 'usage.emptyPeriod'
                : stats.reportedRequests
                  ? 'usage.noTokens'
                  : 'usage.unreported',
            )}
          </p>
        )}
      </ScrollArea>
    </div>
  );
}

export function UsageCharts({
  data,
  query,
}: {
  data: UsageSummary;
  query: UsageQuery;
}) {
  const { t, i18n } = useTranslation();
  const [relative, setRelative] = useState(false);
  const [preview, setPreview] = useState<number>();
  const [pinned, setPinned] = useState<number>();
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [hovered, setHovered] = useState<TrendEntry>();
  const viewport = useRef<HTMLDivElement>(null);
  const { days, peak, users } = useMemo(
    () => buildTrend(data, query),
    [data, query],
  );
  const focusUser = users.find((user) => user.id === highlighted);
  const selected = pinned ?? preview;
  const activeDay = selected === undefined ? undefined : days[selected];
  const activeUser =
    hovered && activeDay?.users.includes(hovered) ? hovered : undefined;
  useLayoutEffect(() => {
    const area = viewport.current;
    if (area) area.scrollLeft = area.scrollWidth;
  }, [query.from, query.to]);
  const number = new Intl.NumberFormat(i18n.language);
  const max = trendScale(peak.totalTokens);
  const stride = days.length < 6 ? 1 : days.length < 12 ? 2 : 4;
  return (
    <section
      className="@container rounded-xl border bg-card p-4 sm:p-6"
      aria-label={t('usage.trend')}
    >
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h2 className="font-semibold">{t('usage.trend')}</h2>
          {peak.totalTokens > 0 && (
            <span
              className="text-xs text-muted-foreground"
              title={number.format(peak.totalTokens)}
            >
              {t('usage.peak', { value: compactTokens(peak.totalTokens) })} ·{' '}
              {peak.date}
            </span>
          )}
        </div>
        <ButtonGroup aria-label={t('usage.trendMode')}>
          {(['volume', 'share'] as const).map((mode) => (
            <Button
              key={mode}
              size="sm"
              variant={relative === (mode === 'share') ? 'default' : 'outline'}
              aria-pressed={relative === (mode === 'share')}
              onClick={() => setRelative(mode === 'share')}
            >
              {t(`usage.${mode}`)}
            </Button>
          ))}
        </ButtonGroup>
      </div>
      <div className="grid gap-5 @3xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0">
          <div className="flex gap-3 pt-2 text-xs text-muted-foreground tabular-nums">
            <div
              aria-hidden="true"
              className="flex h-52 flex-col justify-between text-right leading-none"
            >
              {[4, 3, 2, 1, 0].map((tick) => (
                <span key={tick} className="flex h-0 items-center justify-end">
                  {relative ? `${tick * 25}%` : compactTokens((max * tick) / 4)}
                </span>
              ))}
            </div>
            <ScrollArea
              className="min-w-0 flex-1"
              type="auto"
              viewportProps={{ ref: viewport, className: '[&>div]:block!' }}
            >
              <div
                className="relative mb-10 flex h-52 border-b"
                style={{ minWidth: days.length * 16 }}
                onPointerLeave={() => setPreview(undefined)}
                onBlur={() => setPreview(undefined)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setPinned(undefined);
                    setPreview(undefined);
                  }
                }}
              >
                {[0, 25, 50, 75].map((top) => (
                  <span
                    key={top}
                    className="pointer-events-none absolute inset-x-0 border-t border-dashed"
                    style={{ top: `${top}%` }}
                  />
                ))}
                {days.map((day, index) => {
                  const last = days.length - 1;
                  const tick =
                    !index ||
                    index === last ||
                    (index % stride === 0 && index <= last - stride);
                  return (
                    <button
                      key={day.date}
                      type="button"
                      aria-pressed={pinned === index}
                      aria-label={`${day.date} · ${number.format(day.totalTokens)} tokens · ${t('usage.stepsCount', { count: day.requests })}`}
                      tabIndex={index === (pinned ?? last) ? 0 : -1}
                      onFocus={() => setPreview(index)}
                      onPointerEnter={(event) => {
                        if (
                          event.pointerType === 'mouse' &&
                          pinned === undefined
                        )
                          setPreview(index);
                      }}
                      onClick={() => {
                        setPinned(pinned === index ? undefined : index);
                        setPreview(undefined);
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.key !== 'ArrowLeft' &&
                          event.key !== 'ArrowRight'
                        )
                          return;
                        event.preventDefault();
                        const next =
                          index + (event.key === 'ArrowLeft' ? -1 : 1);
                        const target =
                          event.currentTarget.parentElement?.querySelectorAll(
                            'button',
                          )[next];
                        if (target) {
                          target.focus();
                          if (pinned !== undefined) setPinned(next);
                        }
                      }}
                      className={`relative flex h-full min-w-0 flex-1 items-end justify-center rounded-t-sm px-0.5 outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${selected === index ? 'bg-accent' : ''} ${selected !== undefined && selected !== index ? '[&>span:first-child]:opacity-60' : ''}`}
                    >
                      <Stack
                        day={day}
                        max={relative ? day.totalTokens : max}
                        highlighted={focusUser?.id ?? null}
                        onHover={setHovered}
                      />
                      {tick && (
                        <span
                          aria-hidden="true"
                          className={`absolute top-full mt-2 whitespace-nowrap ${days.length === 1 ? '' : index === 0 ? 'left-0' : index === last ? 'right-0' : ''}`}
                        >
                          {day.date.slice(5).replace('-', '/')}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              <ScrollBar orientation="horizontal" />
            </ScrollArea>
          </div>
          <div className="flex min-h-6 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {focusUser ? (
              <Button
                variant="secondary"
                size="xs"
                className="max-w-full"
                onClick={() => setHighlighted(null)}
              >
                <span className="truncate">{focusUser.label}</span>
                <X />
              </Button>
            ) : null}
            {activeUser && activeDay ? (
              <span className="flex min-w-0 items-center gap-2 text-foreground tabular-nums">
                <span
                  className="size-2.5 shrink-0 rounded-[3px]"
                  style={{ backgroundColor: activeUser.color }}
                />
                <span className="truncate">{activeUser.label}</span>
                <span className="shrink-0">
                  {compactTokens(activeUser.tokens)} tokens ·{' '}
                  {shareFormatter(i18n.language)(
                    activeUser.tokens,
                    activeDay.totalTokens,
                  )}
                </span>
              </span>
            ) : (
              t('usage.trendHint')
            )}
          </div>
        </div>
        <TrendDetails
          day={activeDay}
          totals={data.totals}
          users={users}
          pinned={pinned !== undefined}
          onClear={() => setPinned(undefined)}
          highlighted={focusUser?.id ?? null}
          onHighlight={setHighlighted}
        />
      </div>
    </section>
  );
}
