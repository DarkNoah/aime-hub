import { Badge, ScrollArea } from '@app/plugin-ui';
import type { GexSummary } from '../../types';
import { gexLevels } from '../gex';
import { formatGexAmount } from './draw';

const positiveText = 'text-emerald-700 dark:text-emerald-400';
const negativeText = 'text-rose-700 dark:text-rose-400';
const positiveBadge =
  'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400';
const negativeBadge =
  'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-400';

function fmtNumber(n: number | null, digits: number, suffix = '') {
  if (n === null) return '—';
  return (
    n.toLocaleString('zh-CN', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }) + suffix
  );
}

function fmtSigned(n: number | null, digits: number, suffix = '') {
  if (n === null) return '—';
  return (
    n.toLocaleString('zh-CN', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      signDisplay: 'exceptZero',
    }) + suffix
  );
}

export function GexSummaryPanel({
  summary: s,
  note,
  sized,
}: {
  summary: GexSummary;
  note?: string;
  sized: boolean;
}) {
  const unit = s.currency ?? '元';
  const regime =
    s.net === null
      ? '数据不足'
      : s.net === 0
        ? '中性 Gamma'
        : s.net > 0
          ? '正 Gamma'
          : '负 Gamma';
  const callAbs = s.call !== null ? Math.abs(s.call) : 0;
  const putAbs = s.put !== null ? Math.abs(s.put) : 0;
  const sideTotal = callAbs + putAbs;
  const callShare = sideTotal > 0 ? (callAbs / sideTotal) * 100 : 0;
  const sameStrike = s.callWall !== null && s.callWall === s.putWall;

  return (
    <ScrollArea
      className={sized ? 'min-h-0 flex-1' : 'min-h-0'}
      viewportProps={{
        className: sized
          ? 'h-full [&>div]:!block'
          : 'max-h-[min(22rem,68cqh)] [&>div]:!block',
      }}
    >
      <div className="space-y-2.5 pr-1 text-[11px] tabular-nums">
        {/* Top meta & net GEX hero */}
        <div className="rounded-md border border-border/60 bg-muted/25 px-2.5 py-2">
          <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
            <span className="truncate font-medium text-foreground/80">
              {s.tenor}
            </span>
            <time className="shrink-0">{s.time}</time>
          </div>

          <div className="mt-1.5 flex items-baseline justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-1">
              <span
                className={
                  'text-lg font-semibold tracking-tight ' +
                  (s.net === null || s.net === 0
                    ? 'text-foreground'
                    : s.net > 0
                      ? positiveText
                      : negativeText)
                }
              >
                {formatGexAmount(s.net)}
              </span>
              <span className="whitespace-nowrap text-[10px] text-muted-foreground">
                {unit} / 1%
              </span>
            </div>
            <Badge
              variant="outline"
              className={
                'shrink-0 px-1.5 py-0 text-[10px] ' +
                (s.net ? (s.net > 0 ? positiveBadge : negativeBadge) : '')
              }
            >
              {regime}
            </Badge>
          </div>

          {sideTotal > 0 && (
            <div className="mt-2 space-y-1">
              <div
                className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
                aria-hidden
              >
                <div
                  className="bg-emerald-500/80 transition-all"
                  style={{ width: `${callShare}%` }}
                />
                <div
                  className="bg-rose-500/80 transition-all"
                  style={{ width: `${100 - callShare}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[10px]">
                <span className={positiveText}>
                  Call {formatGexAmount(s.call)}
                </span>
                <span className={negativeText}>
                  Put {formatGexAmount(s.put)}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Key levels matching K-line overlay colors */}
        <div className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-1 text-[10px] font-medium text-muted-foreground">
            <span>
              {s.expiries.length > 1 ? '两期合计' : '关键价位'}
              {s.futureProduct ? ` · ${s.futureProduct} 映射` : ''}
            </span>
            {sameStrike && (
              <Badge
                variant="outline"
                className="px-1.5 py-0 text-[10px]"
                title="看涨和看跌的绝对 Gamma 敞口在同一行权价达到各自峰值"
              >
                行权价相同
              </Badge>
            )}
          </div>
          <dl className="divide-y divide-border/40">
            {gexLevels(s).map(
              ({ name, value: indexPrice, color, contracts }) => {
                const chartPrice =
                  indexPrice === null ? null : indexPrice + s.basis;
                return (
                  <div
                    key={name}
                    className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-0.5 py-1 first:pt-0.5 last:pb-0.5"
                  >
                    <dt className="flex items-center gap-1.5 text-muted-foreground">
                      <span
                        aria-hidden
                        className="size-2 shrink-0 rounded-full"
                        style={{ backgroundColor: color }}
                      />
                      <span>{name}</span>
                    </dt>
                    <dd className="text-right font-medium text-foreground">
                      <span>{fmtNumber(chartPrice, s.digits)}</span>
                      {s.showDetails &&
                        s.futureProduct &&
                        indexPrice !== null && (
                          <span className="ml-1 inline-block whitespace-nowrap text-[10px] font-normal text-muted-foreground">
                            (指 {fmtNumber(indexPrice, 1)})
                          </span>
                        )}
                    </dd>
                    {contracts?.map(({ symbol, expiry, exposure }) => (
                      <dd
                        key={symbol}
                        className="col-span-2 flex flex-wrap items-baseline justify-between gap-x-1 pl-3.5 text-[10px] text-muted-foreground"
                        title={`${symbol} · ${expiry.slice(0, 10)} 到期 · ${formatGexAmount(exposure)} ${unit} / 1%`}
                      >
                        <span className="break-all font-mono">
                          {symbol.replace('CFFEX.', '')}
                        </span>
                        <span
                          className={exposure > 0 ? positiveText : negativeText}
                        >
                          {formatGexAmount(exposure)}
                        </span>
                      </dd>
                    ))}
                  </div>
                );
              },
            )}
          </dl>
        </div>

        {/* Unified metrics grid */}
        <dl className="grid grid-cols-2 gap-1.5">
          <div className="rounded-md border border-border/50 bg-muted/15 px-2 py-1.5">
            <dt className="text-[10px] text-muted-foreground">总绝对 GEX</dt>
            <dd className="mt-0.5 font-medium text-foreground">
              {formatGexAmount(s.gross)}
            </dd>
          </div>
          <div className="rounded-md border border-border/50 bg-muted/15 px-2 py-1.5">
            <dt className="text-[10px] text-muted-foreground">有效合约</dt>
            <dd className="mt-0.5 flex items-center gap-1 font-medium text-foreground">
              <span>
                {s.covered}/{s.contracts}
              </span>
              {s.covered > 0 && s.covered < s.contracts && (
                <span className="text-[9px] font-normal text-amber-600 dark:text-amber-400">
                  部分
                </span>
              )}
            </dd>
          </div>
          <div className="rounded-md border border-border/50 bg-muted/15 px-2 py-1.5">
            <dt className="text-[10px] text-muted-foreground">平值隐波</dt>
            <dd className="mt-0.5 font-medium text-foreground">
              {fmtNumber(s.atmIv, 2, '%')}
            </dd>
          </div>
          <div className="rounded-md border border-border/50 bg-muted/15 px-2 py-1.5">
            <dt className="text-[10px] text-muted-foreground">
              25Δ 偏度 (C−P)
            </dt>
            <dd className="mt-0.5 font-medium text-foreground">
              {fmtSigned(s.skew, 2, ' pp')}
            </dd>
          </div>
        </dl>

        {/* Extended contract & basis details */}
        {(s.futureProduct || s.showDetails) && (
          <dl className="space-y-1 rounded-md border border-border/50 bg-muted/15 px-2.5 py-1.5">
            {s.futureProduct && (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">期现基差</dt>
                <dd className="font-medium text-foreground">
                  {fmtSigned(s.basis, 1, ' 点')}
                </dd>
              </div>
            )}
            {s.showDetails && (
              <>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted-foreground">平值 Γ</dt>
                  <dd className="font-medium text-foreground">
                    {fmtNumber(s.atmGamma, 6)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted-foreground">Γ 合约</dt>
                  <dd className="truncate font-medium text-foreground">
                    {s.atmContract?.replace('CFFEX.', '') ?? '—'}
                  </dd>
                </div>
              </>
            )}
          </dl>
        )}

        {s.covered === 0 && (
          <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[10px] text-amber-700 dark:text-amber-300">
            该分钟缺少可计算敞口的报价或持仓量。
            {!s.currency && '请在「自动同步品种」中检查对应期权链的同步状态。'}
          </p>
        )}

        {note && (
          <p className="border-t border-border/50 pt-1.5 text-[10px] leading-relaxed text-muted-foreground">
            {note}
          </p>
        )}
      </div>
    </ScrollArea>
  );
}
