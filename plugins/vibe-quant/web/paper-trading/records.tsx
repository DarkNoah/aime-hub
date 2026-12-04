import { useState } from 'react';
import {
  Badge,
  Button,
  ScrollArea,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@app/plugin-ui';
import {
  paperPnl,
  shanghaiDay,
  type PaperFill,
  type PaperMark,
  type PaperPosition,
} from '../../paper-trading';
import type { Engine } from '../../shared';
import { dateTime, number, percent } from '../strategies/format';

export const unit = (kind: PaperFill['kind']) =>
  kind === 'stock' ? '股' : '手';
export const priceText = (v?: number | null) =>
  v == null ? '—' : v.toLocaleString('zh-CN', { maximumFractionDigits: 6 });
const direction = (f: PaperFill) =>
  f.kind === 'stock' || f.kind === 'option'
    ? f.entryId
      ? '卖出'
      : '买入'
    : (f.entryId ? '平' : '开') + (f.side === 'long' ? '多' : '空');
function signedValue(v: number | null, format = number) {
  return (
    <span
      className={
        v && v > 0
          ? 'text-rose-600 dark:text-rose-400'
          : v && v < 0
            ? 'text-emerald-600 dark:text-emerald-400'
            : ''
      }
    >
      {v != null && v > 0 ? '+' : ''}
      {format(v)}
    </span>
  );
}

export function PaperRecords({
  fills,
  ledger,
  engine,
  marks,
  onClosePosition,
  busy,
}: {
  fills: PaperFill[];
  ledger: { positions: PaperPosition[]; realized: number; basis: number };
  engine?: Engine;
  marks?: Map<string, PaperMark>;
  onClosePosition: (p: PaperPosition) => void;
  busy: boolean;
}) {
  const [page, setPage] = useState(0);
  const { positions, realized, basis } = ledger;
  const valued = positions.map((position) => {
    const { entry, remaining } = position;
    const mark = entry.engine === engine ? marks?.get(entry.symbol) : undefined;
    const current =
      mark &&
      (engine === 'tdx'
        ? shanghaiDay(mark.time) >= shanghaiDay(entry.quoteTime)
        : mark.time >= entry.quoteTime)
        ? mark
        : undefined;
    const pnl = current ? paperPnl(entry, remaining, current.price) : null;
    const cost = entry.entryPrice * remaining * entry.multiplier;
    const returnRate = pnl !== null && cost > 0 ? pnl / cost : null;
    return { position, entry, mark: current, pnl, returnRate };
  });
  const floating = valued.every((row) => row.pnl !== null)
    ? valued.reduce((sum, row) => sum + row.pnl!, 0)
    : null;
  const total = floating === null ? null : realized + floating;
  const start = Math.max(0, fills.length - page * 20);
  return (
    <section className="min-w-0 space-y-3">
      <dl className="grid grid-cols-3 gap-2 rounded-lg bg-muted/60 p-3 text-xs">
        <div>
          <dt className="text-muted-foreground">已实现盈亏（元）</dt>
          <dd className="mt-1 text-base font-semibold tabular-nums">
            {signedValue(realized)}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">浮动盈亏（元）</dt>
          <dd className="mt-1 text-base font-semibold tabular-nums">
            {signedValue(floating)}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">分组收益率</dt>
          <dd className="mt-1 text-base font-semibold tabular-nums">
            {percent(total !== null && basis > 0 ? total / basis : null)}
          </dd>
        </div>
      </dl>
      <p className="text-xs text-muted-foreground">
        分组收益率按总盈亏除以累计开仓名义金额计算，盈亏均为手续费前金额。
      </p>
      <Tabs defaultValue="history">
        <TabsList>
          <TabsTrigger value="history">成交记录 · {fills.length}</TabsTrigger>
          <TabsTrigger value="positions">
            当前持仓 · {positions.length}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="positions">
          <ScrollArea viewportProps={{ className: 'max-h-72 [&>div]:block!' }}>
            {!positions.length && (
              <p className="py-5 text-center text-sm text-muted-foreground">
                本组暂无持仓
              </p>
            )}
            {valued.map(({ position, entry, mark, pnl, returnRate }) => (
              <div
                key={entry.id}
                className="flex flex-wrap items-center justify-between gap-2 border-b py-3 text-xs"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="break-all">{entry.symbol}</strong>
                    <Badge variant="outline">
                      {entry.side === 'long' ? '多头' : '空头'}
                    </Badge>
                    {position.remaining} {unit(entry.kind)}
                  </div>
                  <p>
                    开仓 {priceText(entry.price)} · 最新{' '}
                    {priceText(mark?.price)} · 浮盈 {signedValue(pnl)} 元
                  </p>
                  <p className="text-muted-foreground">
                    开仓于 {dateTime(entry.time)}
                    {mark
                      ? ' · 行情于 ' + dateTime(mark.time)
                      : ' · 暂无该数据源报价'}
                  </p>
                </div>
                <dl className="ml-auto text-right">
                  <dt className="text-muted-foreground">实时收益率</dt>
                  <dd className="text-sm font-semibold tabular-nums">
                    {signedValue(returnRate, percent)}
                  </dd>
                </dl>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || entry.engine !== engine}
                  title={
                    entry.engine !== engine
                      ? '请切回 ' + entry.engine + ' 行情源'
                      : undefined
                  }
                  onClick={() => onClosePosition(position)}
                >
                  离场
                </Button>
              </div>
            ))}
          </ScrollArea>
        </TabsContent>
        <TabsContent value="history">
          <ScrollArea viewportProps={{ className: 'max-h-72 [&>div]:block!' }}>
            {!fills.length && (
              <p className="py-5 text-center text-sm text-muted-foreground">
                本组暂无成交
              </p>
            )}
            {fills
              .slice(Math.max(0, start - 20), start)
              .reverse()
              .map((f) => (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 border-b py-3 text-xs"
                  key={f.id}
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={f.entryId ? 'outline' : 'secondary'}>
                        {direction(f)}
                      </Badge>
                      <strong className="break-all">{f.symbol}</strong>
                    </div>
                    <p className="text-muted-foreground">
                      {dateTime(f.time)} · {f.quantity} {unit(f.kind)} ×{' '}
                      {priceText(f.price)}
                    </p>
                  </div>
                  {f.entryId && (
                    <p>
                      已实现 {signedValue(paperPnl(f, f.quantity, f.price))} 元
                      ·{' '}
                      {percent(
                        (f.price / f.entryPrice - 1) *
                          (f.side === 'long' ? 1 : -1),
                      )}
                    </p>
                  )}
                </div>
              ))}
          </ScrollArea>
          {fills.length > 20 && (
            <div className="mt-2 flex items-center justify-end gap-3 text-xs">
              <Button
                variant="ghost"
                size="sm"
                disabled={!page}
                onClick={() => setPage((p) => p - 1)}
              >
                上一页
              </Button>
              {page + 1} / {Math.ceil(fills.length / 20)}
              <Button
                variant="ghost"
                size="sm"
                disabled={start <= 20}
                onClick={() => setPage((p) => p + 1)}
              >
                下一页
              </Button>
            </div>
          )}
        </TabsContent>
      </Tabs>
    </section>
  );
}
