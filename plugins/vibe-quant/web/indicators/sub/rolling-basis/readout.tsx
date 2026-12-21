import { useImperativeHandle, useState, type Ref } from 'react';
import { basisChangeLabel, type BasisMinute } from '../../../../rolling-basis';
import type { ChartReadoutHandle } from '../../../chart-readout';
import { basisLines } from './settings';
import type { IndicatorParameters } from '../../types';

const price = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 });
const signedPrice = new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 4,
  signDisplay: 'exceptZero',
});
const bp = new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 2,
  signDisplay: 'exceptZero',
});

export function BasisReadout({
  parameters,
  points,
  time,
  message,
  ref,
}: {
  parameters: IndicatorParameters;
  points: ReadonlyMap<number, BasisMinute>;
  time?: number;
  message: string;
  ref: Ref<ChartReadoutHandle>;
}) {
  const [selection, setSelection] = useState<number | 'latest' | 'empty'>(
    'latest',
  );
  useImperativeHandle(
    ref,
    () => ({
      update: (time, inside) =>
        setSelection(inside ? (time ?? 'empty') : 'latest'),
    }),
    [],
  );
  const stamp = selection === 'latest' ? time : selection;
  const row = typeof stamp === 'number' ? points.get(stamp) : undefined;
  const prior = row?.previousClose;
  return (
    <section
      aria-label="滚动升贴水率"
      className="flex shrink-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t bg-card px-3 py-1.5 text-[11px] tabular-nums"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        <span title="右轴 · 窗口内期货相对走强（bp）">
          <i className="mr-1 inline-block h-2 w-1.5 bg-[#cc3e4d]" />
          正动量
        </span>
        <span title="右轴 · 窗口内期货相对走弱（bp）">
          <i className="mr-1 inline-block h-2 w-1.5 bg-[#248659]" />
          负动量
        </span>
        {basisLines(parameters).map((line) => (
          <span
            key={line.id}
            className="inline-flex items-center gap-1"
            title={`左轴 · 升贴水率均值 ${row?.means?.[line.period]?.toFixed(3) ?? '—'}%`}
          >
            <i
              className="w-4 border-t-2"
              style={{ borderColor: line.color, borderTopStyle: line.style }}
            />
            {line.period} 分钟
          </span>
        ))}
      </div>
      <dl className="flex flex-wrap gap-x-4 gap-y-1">
        <div
          className="flex gap-1"
          title={message || '现货减期货 · 括号内为升贴水率'}
        >
          <dt className="text-muted-foreground">
            {selection === 'latest' ? '当前基差' : '指针基差'}
          </dt>
          <dd>
            {row?.basis !== undefined
              ? `${price.format(row.basis)}（${row.rate.toFixed(3)}%）`
              : '—'}
            {row?.provisional && ' 暂估'}
            {row?.spotCloseOnly && (
              <span
                className="text-muted-foreground"
                title="现货只有分时收盘价，缺少高低价时不生成波动信号"
              >
                {' '}
                · 通达信分时
              </span>
            )}
          </dd>
        </div>
        <div
          className="flex gap-1"
          title={
            prior
              ? `${prior.date} · ${row?.contract} 收盘`
              : '缺少可核实的上一交易日收盘配对行情'
          }
        >
          <dt className="text-muted-foreground">昨收基差</dt>
          <dd>
            {prior
              ? `${price.format(prior.basis)}（${prior.rate.toFixed(3)}%）`
              : '—'}
          </dd>
        </div>
        <div
          className="flex gap-1"
          title="基差变化 · 括号内为升贴水率变化，1 bp = 0.01 个百分点"
        >
          <dt className="text-muted-foreground">较昨收</dt>
          <dd>
            {prior && row?.basis !== undefined
              ? `${signedPrice.format(row.basis - prior.basis)}（${bp.format((row.rate - prior.rate) * 100)} bp）`
              : '—'}
          </dd>
        </div>
      </dl>
      {row && (
        <span className="sr-only">
          {row.contract}，近 {parameters.minutes ?? 15} 个交易分钟，
          {basisChangeLabel(row) || '动量窗口积累中'}。{row.signal}
        </span>
      )}
      {message && !row && (
        <span className="text-muted-foreground">{message}</span>
      )}
    </section>
  );
}
