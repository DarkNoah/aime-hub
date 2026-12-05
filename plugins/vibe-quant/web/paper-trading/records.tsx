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
  paperReturn,
  paperQuantityUnit,
  paperCurrency,
  isPerpetual,
  paperFutureMarginRate,
  type paperLedger,
  valuePaperPositions,
  type PaperFill,
  type PaperMark,
  type PaperPosition,
  type PaperAccountSettings,
  type PaperFeeRule,
} from '../../paper-trading';
import type { Engine } from '../../shared';
import { dateTime, number, percent } from '../strategies/format';

export const priceText = (v?: number | null) =>
  v == null ? '—' : v.toLocaleString('zh-CN', { maximumFractionDigits: 8 });
const feeText = (fee: PaperFeeRule) =>
  fee.mode === 'fixed' ? number(fee.value) + ' 元/笔' : fee.value + '%';
const direction = (f: PaperFill) =>
  f.kind === 'stock' ||
  f.kind === 'option' ||
  (f.kind === 'crypto' && !isPerpetual(f.symbol))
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

function ReturnMetric({ live, rate }: { live: boolean; rate: number | null }) {
  return (
    <dl className="ml-auto text-right">
      <dt className="text-muted-foreground">
        {live ? '实时收益率' : '已实现收益率'}
      </dt>
      <dd className="text-sm font-semibold tabular-nums">
        {signedValue(rate, percent)}
      </dd>
    </dl>
  );
}

export function PaperRecords({
  fills,
  ledger,
  settings,
  availableCash,
  engine,
  marks,
  onClosePosition,
  busy,
}: {
  fills: PaperFill[];
  ledger: ReturnType<typeof paperLedger>;
  settings: PaperAccountSettings;
  availableCash: number;
  engine?: Engine;
  marks?: Map<string, PaperMark>;
  onClosePosition: (p: PaperPosition) => void;
  busy: boolean;
}) {
  const [page, setPage] = useState(0);
  const crypto = settings.accountType === 'crypto';
  const currency = paperCurrency(settings);
  const money = crypto ? priceText : number;
  const { positions, realized } = ledger;
  const { valued, liveRates, floating, total } = valuePaperPositions(
    ledger,
    (entry) => (entry.engine === engine ? marks?.get(entry.symbol) : undefined),
  );
  const start = Math.max(0, fills.length - page * 20);
  return (
    <section className="min-w-0 space-y-3">
      {settings.execution !== 'binance-demo' && (
        <>
          <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/60 p-3 text-xs @sm/paper:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">初始资金（{currency}）</dt>
              <dd className="mt-1 text-base font-semibold tabular-nums">
                {money(settings.initialCapital)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">账户权益（{currency}）</dt>
              <dd className="mt-1 text-base font-semibold tabular-nums">
                {money(total === null ? null : settings.initialCapital + total)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">可用资金（{currency}）</dt>
              <dd className="mt-1 text-base font-semibold tabular-nums">
                {money(availableCash)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                已实现盈亏（{currency}）
              </dt>
              <dd className="mt-1 text-base font-semibold tabular-nums">
                {signedValue(realized, money)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">浮动盈亏（{currency}）</dt>
              <dd className="mt-1 text-base font-semibold tabular-nums">
                {signedValue(floating, money)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">账户收益率</dt>
              <dd className="mt-1 text-base font-semibold tabular-nums">
                {percent(
                  total === null ? null : total / settings.initialCapital,
                )}
              </dd>
            </div>
          </dl>
          <p className="text-xs text-muted-foreground">
            {crypto ? '现货买入手续费' : '入场手续费'}{' '}
            {feeText(settings.entryFee)} ·{' '}
            {crypto ? '现货卖出手续费' : '离场手续费'}{' '}
            {feeText(settings.exitFee)} · 累计手续费 {money(ledger.fees)}{' '}
            {currency} · 滑点 {settings.slippageTicks} 跳
          </p>
          <p className="text-xs text-muted-foreground">
            {crypto ? (
              `现货全额买入。USDT 永续按开仓杠杆占用保证金，默认 ${settings.leverage}×，开平仓手续费 ${settings.perpetualFeePct}%。手续费按成交额折算为 USDT。模拟账本暂未计入永续资金费和自动强平。`
            ) : (
              <>
                股票与期权按成交额全额占用资金，期货按开仓名义金额的{' '}
                {paperFutureMarginRate * 100}%
                占用模拟保证金。账户收益率按扣费后的总盈亏除以初始资金计算。
              </>
            )}
          </p>
        </>
      )}
      {settings.execution === 'binance-demo' && (
        <p className="text-xs text-muted-foreground">
          以下为本应用的成交批次。批次盈亏计入 USDT
          和基础币手续费，其他币种手续费按原币显示。资金费体现在永续钱包中。
        </p>
      )}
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
                此账户暂无持仓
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
                    {entry.strategyName && (
                      <Badge variant="secondary">{entry.strategyName}</Badge>
                    )}
                    <Badge variant="outline">
                      {entry.side === 'long' ? '多头' : '空头'}
                      {entry.leverage && ` · ${entry.leverage}×`}
                    </Badge>
                    {position.remaining}{' '}
                    {paperQuantityUnit(entry.kind, entry.symbol)}
                  </div>
                  <p>
                    {entry.kind === 'option' ? '持仓均价' : '开仓'}{' '}
                    {priceText(position.cost.entryPrice)} · 最新{' '}
                    {priceText(mark?.price)} · 浮盈 {signedValue(pnl, money)}{' '}
                    {currency}
                  </p>
                  <p className="text-muted-foreground">
                    开仓于 {dateTime(entry.time)}
                    {mark
                      ? ' · 行情于 ' + dateTime(mark.time)
                      : ' · 暂无该数据源报价'}
                  </p>
                </div>
                <ReturnMetric live rate={returnRate} />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    busy ||
                    entry.engine !== engine ||
                    (crypto && !entry.exchangeOrderId)
                  }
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
                此账户暂无成交
              </p>
            )}
            {fills
              .slice(Math.max(0, start - 20), start)
              .reverse()
              .map((f) => {
                const liveRate = liveRates.get(f.id);
                const realizedPnl = f.entryId
                  ? (ledger.realizedByClose.get(f.id) ?? null)
                  : (ledger.realizedByEntry.get(f.id) ?? null);
                return (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 border-b py-3 text-xs"
                    key={f.id}
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={f.entryId ? 'outline' : 'secondary'}>
                          {direction(f)}
                          {f.leverage && ` · ${f.leverage}×`}
                        </Badge>
                        <strong className="break-all">{f.symbol}</strong>
                        {f.strategyName && (
                          <Badge variant="secondary">{f.strategyName}</Badge>
                        )}
                      </div>
                      <p className="text-muted-foreground">
                        {dateTime(f.time)} · {f.quantity}{' '}
                        {paperQuantityUnit(f.kind, f.symbol)} ×{' '}
                        {priceText(f.price)} · 手续费{' '}
                        {f.commissions
                          ? f.commissions
                              .map((c) => money(c.amount) + ' ' + c.asset)
                              .join(' + ') || '0'
                          : money(f.fee ?? 0) + ' ' + currency}
                      </p>
                      {f.entryId && (
                        <p>
                          {f.kind === 'option' && (
                            <>平仓成本均价 {priceText(f.entryPrice)} · </>
                          )}
                          已实现盈亏 {signedValue(realizedPnl, money)}{' '}
                          {currency}
                        </p>
                      )}
                    </div>
                    <ReturnMetric
                      live={liveRate !== undefined}
                      rate={
                        liveRate === undefined
                          ? paperReturn(f, f.quantity, realizedPnl)
                          : liveRate
                      }
                    />
                  </div>
                );
              })}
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
