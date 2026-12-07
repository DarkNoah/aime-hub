import { useLayoutEffect, useRef, type ReactNode } from 'react';
import {
  Badge,
  ScrollArea,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@app/plugin-ui';
import type { GexStrike } from '../../../../gex';
import type { IndicatorDashboard } from '../../types';

type Profile = NonNullable<IndicatorDashboard['gexProfile']>;
const positive = 'text-emerald-700 dark:text-emerald-400';
const negative = 'text-rose-700 dark:text-rose-400';
const signed = new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 2,
  signDisplay: 'exceptZero',
});
const points = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const chartPoints = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

function amount(n: number | null) {
  if (n === null) return '—';
  if (Math.abs(n) >= 1e8) return signed.format(n / 1e8) + '亿';
  if (Math.abs(n) >= 1e4) return signed.format(n / 1e4) + '万';
  return signed.format(n);
}

function StrikeTable({
  snapshot: s,
  futureProduct,
  basis,
  tenor,
  sized,
}: Profile & { sized: boolean }) {
  const viewport = useRef<HTMLDivElement>(null);
  const currentRow = useRef<HTMLTableRowElement>(null);
  const cashIndex = !futureProduct && !s.currency;
  const rows = new Map<number, { exposure?: GexStrike; labels: string[] }>(
    s.strikes.map((row) => [row.strike, { exposure: row, labels: [] }]),
  );
  for (const [price, label] of [
    // Group markers in index coordinates before projecting onto the chart.
    [
      s.spot,
      s.currency
        ? '标的指数'
        : futureProduct
          ? futureProduct + ' 现价'
          : '指数现价',
    ],
    [s.flip, 'Gamma Flip'],
    [s.callWall, 'Call Wall'],
    [s.putWall, 'Put Wall'],
  ] as const) {
    if (price === null) continue;
    const row = rows.get(price) ?? { labels: [] as string[] };
    row.labels.push(label);
    rows.set(price, row);
  }
  const max = Math.max(0, ...s.strikes.map((row) => Math.abs(row.net ?? 0)));
  // Open around the chart close, preserving manual scroll on refresh.
  useLayoutEffect(() => {
    const el = viewport.current,
      current = currentRow.current;
    if (el && current)
      el.scrollTop +=
        current.getBoundingClientRect().top -
        el.getBoundingClientRect().top -
        (el.clientHeight - current.clientHeight) / 2;
  }, [tenor, futureProduct]);
  return (
    <ScrollArea
      className={sized ? 'min-h-0 flex-1' : undefined}
      viewportProps={{
        ref: viewport,
        className:
          (sized ? 'h-full' : 'max-h-[min(12rem,32cqh)]') +
          ' overscroll-contain [&>div]:!block',
        tabIndex: 0,
        'aria-label': '各行权价净敞口',
      }}
    >
      <table className="w-full table-fixed border-collapse text-[10px] tabular-nums">
        <caption className="sr-only">
          行权价净敞口，{s.currency ?? '人民币元'} / 指数变动
          1%。星号表示部分合约有数据。
        </caption>
        <thead className="sticky top-0 z-10 bg-card text-muted-foreground">
          <tr className="text-right">
            {cashIndex ? (
              <th className="w-[30%] py-1 text-left font-normal">指数点位</th>
            ) : (
              <>
                <th className="w-[18%] py-1 text-left font-normal">
                  {s.currency ? '标的价位' : futureProduct + ' 点位'}
                </th>
                <th className="w-[18%] text-left font-normal">行权价</th>
              </>
            )}
            <th className="w-[22%] font-normal">
              <span className="flex justify-between px-1">
                <span>负</span>
                <span>0</span>
                <span>正</span>
              </span>
            </th>
            <th className="w-[24%] pr-1 font-normal">
              净额（{s.currency ?? '元'}）
            </th>
            <th className="pl-1 text-left font-normal">标记</th>
          </tr>
        </thead>
        <tbody>
          {[...rows]
            .sort(([a], [b]) => b - a)
            .map(([indexLevel, { exposure, labels }]) => {
              const isCurrent = indexLevel === s.spot;
              const net = exposure?.net ?? null;
              const partial =
                exposure &&
                exposure.covered > 0 &&
                exposure.covered < exposure.contracts;
              return (
                <tr
                  key={indexLevel}
                  ref={isCurrent ? currentRow : undefined}
                  className={
                    isCurrent
                      ? 'border-y bg-muted/60'
                      : 'border-t border-border/50'
                  }
                >
                  <th scope="row" className="py-1 text-left font-medium">
                    {cashIndex
                      ? points.format(indexLevel)
                      : chartPoints.format(
                          isCurrent ? s.future : indexLevel + basis,
                        )}
                  </th>
                  {!cashIndex && (
                    <td className="text-left text-muted-foreground">
                      {exposure ? points.format(exposure.strike) : '—'}
                    </td>
                  )}
                  <td className="relative">
                    <span
                      aria-hidden
                      className="absolute inset-y-0 left-1/2 border-l border-border"
                    />
                    {net !== null && net !== 0 && (
                      <span
                        aria-hidden
                        className={
                          'absolute top-1/2 h-2 -translate-y-1/2 ' +
                          (net > 0
                            ? 'left-1/2 rounded-r-sm bg-emerald-500'
                            : 'right-1/2 rounded-l-sm bg-rose-500')
                        }
                        style={{ width: (Math.abs(net) / max) * 50 + '%' }}
                      />
                    )}
                  </td>
                  <td
                    className={
                      'pr-1 text-right ' +
                      (net === null || net === 0
                        ? 'text-muted-foreground'
                        : net > 0
                          ? positive
                          : negative)
                    }
                    title={
                      exposure &&
                      '有效合约 ' + exposure.covered + '/' + exposure.contracts
                    }
                  >
                    {exposure ? amount(net) : ''}
                    {partial && '*'}
                  </td>
                  <td className="pl-1">
                    {labels.map((label) => (
                      <span
                        key={label}
                        className="mr-0.5 inline-block rounded border bg-muted/40 px-1 text-[9px]"
                      >
                        {label}
                      </span>
                    ))}
                  </td>
                </tr>
              );
            })}
        </tbody>
      </table>
    </ScrollArea>
  );
}

export function GexProfile({
  profile,
  tab,
  sized,
  onTabChange,
  children,
}: {
  profile: Profile;
  tab: string;
  sized: boolean;
  onTabChange: (tab: string) => void;
  children: ReactNode;
}) {
  const { net, time, tenor, snapshot: s } = profile;
  const regime =
    net === null
      ? '数据不足'
      : net === 0
        ? '中性 Gamma'
        : net > 0
          ? '正 Gamma'
          : '负 Gamma';
  return (
    <div className={sized ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'min-w-0'}>
      <div className="flex flex-wrap items-center justify-between gap-1 border-t pt-2 text-[10px] text-muted-foreground">
        <span>净 GEX · {tenor}</span>
        <time>{time} · 北京时间</time>
      </div>
      <div className="my-1 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="text-xl font-semibold tracking-tight tabular-nums">
            {amount(net)}
          </span>
          <span className="ml-1 text-[10px] text-muted-foreground">
            {s.currency ?? '元'} / 指数变动 1%
          </span>
        </div>
        <Badge
          variant="outline"
          className={net ? (net > 0 ? positive : negative) : ''}
        >
          {regime}
        </Badge>
      </div>
      <p className="mb-2 text-[10px] text-muted-foreground">
        持仓估算 · 有效合约 {s.covered}/{s.contracts}
        {s.covered < s.contracts && ' · 部分覆盖'}
      </p>
      <Tabs
        value={tab}
        onValueChange={onTabChange}
        className="min-h-0 flex-1 gap-1"
      >
        <TabsList aria-label="GEX 面板视图" className="h-7 w-full">
          <TabsTrigger className="text-[11px]" value="profile">
            行权价分布
          </TabsTrigger>
          <TabsTrigger className="text-[11px]" value="summary">
            指标明细
          </TabsTrigger>
        </TabsList>
        <TabsContent value="profile" className="flex min-h-0 flex-col">
          {s.covered ? (
            <StrikeTable {...profile} sized={sized} />
          ) : (
            <p className="py-3 text-muted-foreground">
              该分钟缺少可计算敞口的报价或持仓量。
              {!s.currency &&
                '请在「自动同步品种」中检查对应期权链的同步状态。'}
            </p>
          )}
          {s.strikes.some(
            (row) => row.covered > 0 && row.covered < row.contracts,
          ) && (
            <p className="mt-1 text-[10px] text-muted-foreground">
              * 仅计入该行权价已覆盖的合约
            </p>
          )}
        </TabsContent>
        <TabsContent value="summary" className="flex min-h-0 flex-col">
          {children}
        </TabsContent>
      </Tabs>
    </div>
  );
}
