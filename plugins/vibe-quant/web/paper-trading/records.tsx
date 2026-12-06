import { Badge, Button, ScrollArea } from '@app/plugin-ui';
import {
  paperReturn,
  paperQuantityUnit,
  paperCurrency,
  isPerpetual,
  paperFutureMarginRate,
  type PaperRecordsPage,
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
  data,
  loading,
  onPageChange,
  settings,
  availableCash,
  engine,
  marks,
  onClosePosition,
  busy,
}: {
  data: PaperRecordsPage;
  loading: boolean;
  onPageChange: (page: number) => void;
  settings: PaperAccountSettings;
  availableCash: number;
  engine?: Engine;
  marks?: Map<string, PaperMark>;
  onClosePosition: (p: PaperPosition) => void;
  busy: boolean;
}) {
  const { ledger, records, page, pages } = data;
  const crypto = settings.accountType === 'crypto';
  const currency = paperCurrency(settings);
  const money = crypto ? priceText : number;
  const { realized } = ledger;
  const { liveLots, floating, total } = valuePaperPositions(ledger, (entry) =>
    entry.engine === engine ? marks?.get(entry.symbol) : undefined,
  );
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
              <dt className="text-muted-foreground">
                累计手续费（{currency}）
              </dt>
              <dd className="mt-1 text-base font-semibold tabular-nums">
                {money(ledger.fees)}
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
            {feeText(settings.exitFee)} · 滑点 {settings.slippageTicks} 跳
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
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium tabular-nums">
          成交 {data.total} 笔 · 当前持仓 {ledger.positions.length} 项
        </h3>
        <dl
          className="flex items-baseline gap-2 text-sm"
          title={
            floating === null
              ? '部分持仓缺少有效报价'
              : '当前账户所有未平仓批次的浮动盈亏'
          }
        >
          <dt className="text-muted-foreground">持仓总盈亏</dt>
          <dd className="font-semibold tabular-nums">
            {signedValue(floating, money)} {currency}
          </dd>
        </dl>
      </div>
      <ScrollArea
        key={page}
        viewportProps={{ className: 'max-h-72 [&>div]:block!' }}
      >
        {!records.length && (
          <p className="py-5 text-center text-sm text-muted-foreground">
            此账户暂无交易记录
          </p>
        )}
        <ul aria-label="交易记录" className="divide-y">
          {records.map(({ fill, realizedPnl }) => {
            const live = liveLots.get(fill.id);
            const unit = paperQuantityUnit(fill.kind, fill.symbol);
            const position = live?.position;
            const grouped = position && position.lots.length > 1;
            return (
              <li
                key={fill.id}
                className="flex flex-wrap items-center justify-between gap-2 py-3 text-xs"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="break-all">{fill.symbol}</strong>
                    <Badge variant="outline">
                      {direction(fill)}
                      {fill.leverage && ` · ${fill.leverage}×`}
                    </Badge>
                    {!fill.entryId && (
                      <Badge variant={live ? 'secondary' : 'outline'}>
                        {live
                          ? realizedPnl === null
                            ? '持仓中'
                            : '部分平仓'
                          : '已平仓'}
                      </Badge>
                    )}
                    {fill.strategyName && (
                      <Badge variant="secondary">{fill.strategyName}</Badge>
                    )}
                    {fill.monitor && (
                      <Badge variant="secondary">
                        行情 · {fill.monitor.name}
                      </Badge>
                    )}
                  </div>
                  <p className="text-muted-foreground">
                    {dateTime(fill.time)} · {fill.quantity} {unit} ×{' '}
                    {priceText(fill.price)} · 手续费{' '}
                    {fill.commissions
                      ? fill.commissions
                          .map((c) => money(c.amount) + ' ' + c.asset)
                          .join(' + ') || '0'
                      : money(fill.fee ?? 0) + ' ' + currency}
                  </p>
                  {live && (
                    <p>
                      剩余 {live.remaining} {unit} · 最新{' '}
                      {priceText(live.mark?.price)} · 浮盈{' '}
                      {signedValue(live.pnl, money)} {currency}
                    </p>
                  )}
                  {live && (
                    <p className="text-muted-foreground">
                      {grouped && (
                        <>
                          合计持仓 {position.remaining} {unit} · 持仓均价{' '}
                          {priceText(position.cost.entryPrice)} ·{' '}
                        </>
                      )}
                      {live.mark
                        ? '行情于 ' + dateTime(live.mark.time)
                        : '暂无该数据源报价'}
                    </p>
                  )}
                  {realizedPnl !== null && (
                    <p>
                      {fill.entryId && fill.kind === 'option' && (
                        <>平仓成本均价 {priceText(fill.entryPrice)} · </>
                      )}
                      已实现盈亏 {signedValue(realizedPnl, money)} {currency}
                    </p>
                  )}
                </div>
                <ReturnMetric
                  live={!!live}
                  rate={
                    live
                      ? live.returnRate
                      : paperReturn(fill, fill.quantity, realizedPnl)
                  }
                />
                {position && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      busy ||
                      fill.engine !== engine ||
                      (crypto && !position.entry.exchangeOrderId)
                    }
                    title={
                      fill.engine !== engine
                        ? '请切回 ' + fill.engine + ' 行情源'
                        : undefined
                    }
                    onClick={() => onClosePosition(position)}
                  >
                    {grouped ? '合并持仓离场' : '离场'}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </ScrollArea>
      {pages > 1 && (
        <nav
          aria-label="交易记录分页"
          aria-busy={loading}
          className="flex items-center justify-end gap-3 text-xs"
        >
          <Button
            variant="ghost"
            size="sm"
            disabled={loading || page === 1}
            onClick={() => onPageChange(page - 1)}
          >
            上一页
          </Button>
          <span aria-live="polite">
            {page} / {pages}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={loading || page === pages}
            onClick={() => onPageChange(page + 1)}
          >
            下一页
          </Button>
        </nav>
      )}
    </section>
  );
}
