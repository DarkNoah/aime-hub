import { memo } from 'react';
import {
  ScrollArea,
  ScrollBar,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@app/plugin-ui';
import type { BacktestResult } from '../../strategy-types';
import type { BacktestOverview } from '../../backtest-view-types';
import { number, percent } from './format';

type PeriodReturn = BacktestResult['monthly_returns'][number];
type PeriodCounts = BacktestOverview['period_trade_counts'];
const countColumns = [
  ['winning_trades', '盈利笔数'],
  ['losing_trades', '亏损笔数'],
  ['breakeven_trades', '持平笔数'],
] as const;

function returnColor(value: number | null) {
  if (value === null) return 'text-muted-foreground';
  if (value > 0) return 'text-rose-600 dark:text-rose-400';
  if (value < 0) return 'text-emerald-600 dark:text-emerald-400';
  return 'text-muted-foreground';
}

function PeriodRow({
  row,
  points,
  annual = false,
  tradeCounts,
}: {
  row: PeriodReturn;
  points: boolean;
  annual?: boolean;
  tradeCounts?: PeriodCounts;
}) {
  const counts = tradeCounts?.[row.period];
  const total = counts
    ? counts.winning_trades + counts.losing_trades + counts.breakeven_trades
    : 0;
  return (
    <TableRow
      className={
        annual
          ? 'border-y bg-muted/50 font-semibold hover:bg-muted/50'
          : undefined
      }
    >
      <TableCell className="tabular-nums">
        {annual ? `${row.period} 年合计` : row.period}
      </TableCell>
      {!points && (
        <TableCell
          className={`text-right tabular-nums ${returnColor(row.return)}`}
        >
          {percent(row.return)}
        </TableCell>
      )}
      <TableCell className={`text-right tabular-nums ${returnColor(row.pnl)}`}>
        {number(row.pnl)}
      </TableCell>
      {tradeCounts && (
        <>
          <TableCell className="text-right tabular-nums">
            {number(total)}
          </TableCell>
          {countColumns.map(([key]) => (
            <TableCell key={key} className="text-right tabular-nums">
              {number(counts?.[key] ?? 0)}
            </TableCell>
          ))}
          <TableCell className="text-right tabular-nums">
            {percent(counts && total ? counts.winning_trades / total : null)}
          </TableCell>
        </>
      )}
    </TableRow>
  );
}

export const PeriodReturns = memo(function PeriodReturns({
  monthly,
  yearly,
  points = false,
  currency = '元',
  tradeCounts,
}: {
  monthly: PeriodReturn[];
  yearly: PeriodReturn[];
  points?: boolean;
  currency?: string;
  tradeCounts?: PeriodCounts;
}) {
  const groups = new Map<
    string,
    { months: PeriodReturn[]; total?: PeriodReturn }
  >();
  for (const total of yearly) {
    groups.set(total.period, { months: [], total });
  }
  for (const month of monthly) {
    const year = month.period.slice(0, 4);
    const group = groups.get(year) ?? { months: [] };
    group.months.push(month);
    groups.set(year, group);
  }
  const years = [...groups.entries()].sort(([a], [b]) => b.localeCompare(a));

  return (
    <div className="space-y-2">
      <div className="rounded-md border">
        <ScrollArea className="w-full">
          <Table aria-label="月度收益与年度合计">
            <TableHeader>
              <TableRow>
                <TableHead>时间</TableHead>
                {!points && (
                  <TableHead className="text-right">收益率</TableHead>
                )}
                <TableHead className="text-right">
                  收益（{points ? '点' : currency}）
                </TableHead>
                {tradeCounts && (
                  <>
                    <TableHead className="text-right">平仓笔数</TableHead>
                    {countColumns.map(([key, label]) => (
                      <TableHead key={key} className="text-right">
                        {label}
                      </TableHead>
                    ))}
                    <TableHead className="text-right">胜率</TableHead>
                  </>
                )}
              </TableRow>
            </TableHeader>
            {years.map(([year, { months, total }]) => (
              <TableBody key={year}>
                {months
                  .sort((a, b) => b.period.localeCompare(a.period))
                  .map((month) => (
                    <PeriodRow
                      key={month.period}
                      row={month}
                      points={points}
                      tradeCounts={tradeCounts}
                    />
                  ))}
                {total && (
                  <PeriodRow
                    row={total}
                    points={points}
                    annual
                    tradeCounts={tradeCounts}
                  />
                )}
              </TableBody>
            ))}
            {!years.length && (
              <TableBody>
                <TableRow>
                  <TableCell
                    colSpan={
                      (points ? 2 : 3) +
                      (tradeCounts ? countColumns.length + 2 : 0)
                    }
                    className="py-10 text-center text-muted-foreground"
                  >
                    暂无月度或年度收益数据
                  </TableCell>
                </TableRow>
              </TableBody>
            )}
          </Table>
          <ScrollBar orientation="horizontal" />
        </ScrollArea>
      </div>
      {years.length > 0 && (
        <p className="text-xs text-muted-foreground">
          年度合计仅包含已计算行情覆盖的时间。
          {tradeCounts &&
            '每条平仓记录按平仓交易日归属，以净收益判断盈亏。胜率 = 盈利笔数 ÷ 平仓笔数，持平计入分母。'}
        </p>
      )}
    </div>
  );
});
