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
    ? '买入'
    : f.side === 'long'
      ? '做多'
      : '做空';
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
  onQuickClose,
  closingId,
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
  onQuickClose: (entryId?: string) => void;
  closingId?: string;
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
            {crypto ? '现货买入手续费' : '开仓手续费'}{' '}
            {feeText(settings.entryFee)} ·{' '}
            {crypto ? '现货卖出手续费' : '平仓手续费'}{' '}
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
          交易 {data.total} 笔 · 当前持仓 {ledger.positions.length} 项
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
        <Button
          size="sm"
          variant="outline"
          className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
          title="按市价平掉当前账户所有分页中的剩余持仓"
          disabled={busy || loading || !liveLots.size}
          onClick={() => onQuickClose()}
        >
          {closingId === 'all' ? '全部平仓中…' : '一键全平'}
        </Button>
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
          {records.map(({ fill, exits, realizedPnl }) => {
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
                    <Badge variant={live ? 'secondary' : 'outline'}>
                      {live ? (exits.length ? '部分平仓' : '持仓中') : '已平仓'}
                    </Badge>
                    {fill.strategyName && (
                      <Badge variant="secondary">{fill.strategyName}</Badge>
                    )}
                    {fill.monitor && (
                      <Badge variant="secondary">
                        行情 · {fill.monitor.name}
                      </Badge>
                    )}
                  </div>
                  {[fill, ...exits].map((trade, index) => (
                    <p
                      key={trade.id}
                      className="text-muted-foreground tabular-nums"
                    >
                      <span className="font-medium text-foreground">
                        {index === 0 ? '开仓' : '平仓'}
                      </span>{' '}
                      {dateTime(trade.time)} · {trade.quantity} {unit} ×{' '}
                      {priceText(trade.price)} · 手续费{' '}
                      {trade.commissions
                        ? trade.commissions
                            .map((c) => money(c.amount) + ' ' + c.asset)
                            .join(' + ') || '0'
                        : money(trade.fee ?? 0) + ' ' + currency}
                      {trade.reason && (
                        <span className="mt-0.5 block whitespace-pre-wrap wrap-anywhere">
                          <span className="text-foreground">
                            {index === 0 ? '开仓原因' : '平仓原因'}
                          </span>{' '}
                          {trade.reason}
                        </span>
                      )}
                    </p>
                  ))}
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
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={
                        busy ||
                        loading ||
                        fill.engine !== engine ||
                        (crypto && !position.entry.exchangeOrderId)
                      }
                      title={
                        fill.engine !== engine
                          ? '请切回 ' + fill.engine + ' 行情源'
                          : '填写平仓数量'
                      }
                      onClick={() => onClosePosition(position)}
                    >
                      {grouped ? '合并平仓' : '平仓'}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={
                        busy || loading || (crypto && !fill.exchangeOrderId)
                      }
                      title={`仅平掉本笔 ${fill.symbol} 剩余的 ${live.remaining} ${unit}`}
                      onClick={() => onQuickClose(fill.id)}
                    >
                      {closingId === fill.id ? '平仓中…' : '本笔全平'}
                    </Button>
                  </div>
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
