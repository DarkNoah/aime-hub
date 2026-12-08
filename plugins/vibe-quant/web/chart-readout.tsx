import { useImperativeHandle, useMemo, useState, type Ref } from 'react';
import { Badge } from '@app/plugin-ui';
import { footprintStep, type FootprintData } from '../footprint';
import type { AtmIvPoint, GexSnapshot } from '../gex';
import { indexOptionFamily } from '../option-families';
import type { Bar } from '../shared';
import { formatGexAmount } from './indicators/main/gex/draw';
import { pricePrecision, readoutQuantity, readoutTime } from './readout-format';
import { barLabelTime } from './chart-time';

export interface ChartReadoutHandle {
  update: (
    time: number | null,
    inside: boolean,
    price?: number | null,
    footprintTime?: number,
    gexStrike?: number | null,
  ) => void;
}

/** Mouse movement only renders this small readout, not the chart or indicators. */
export function ChartReadout({
  bars,
  priceTick,
  footprint,
  gexSnapshot,
  atmIv,
  replay = false,
  ref,
}: {
  bars: Bar[];
  priceTick: number;
  footprint?: { data?: FootprintData; message: string };
  gexSnapshot?: GexSnapshot;
  atmIv?: {
    points: ReadonlyMap<number, AtmIvPoint>;
    message: string;
    color: string;
  };
  replay?: boolean;
  ref: Ref<ChartReadoutHandle>;
}) {
  const [selection, setSelection] = useState<number | 'latest' | 'empty'>(
    'latest',
  );
  const byTime = useMemo(
    () => new Map(bars.map((bar) => [bar.time, bar])),
    [bars],
  );
  const [bubbleTime, setBubbleTime] = useState<number>();
  const [pointerPrice, setPointerPrice] = useState<number | null>(null);
  const [hoveredGexStrike, setHoveredGexStrike] = useState<number | null>(null);
  const trackPrice = !!footprint;
  const trackGex = !!gexSnapshot;
  const tick = priceTick > 0 ? priceTick : 0.01;
  const levelsByTime = useMemo(
    () =>
      new Map(
        footprint?.data?.bars.map((b) => [
          b.time,
          { levels: b.levels, step: footprintStep(b.levels, tick) },
        ]),
      ),
    [footprint?.data, tick],
  );
  const gexByStrike = useMemo(
    () => new Map(gexSnapshot?.strikes.map((row) => [row.strike, row]) ?? []),
    [gexSnapshot?.strikes],
  );
  useImperativeHandle(
    ref,
    () => ({
      update: (time, inside, price, footprintTime, gexStrike) => {
        setSelection(!inside ? 'latest' : (time ?? 'empty'));
        if (trackPrice) setBubbleTime(footprintTime);
        if (trackPrice) setPointerPrice(inside ? (price ?? null) : null);
        if (trackGex) setHoveredGexStrike(inside ? (gexStrike ?? null) : null);
      },
    }),
    [trackPrice, trackGex],
  );
  const bar =
    selection === 'latest'
      ? bars.at(-1)
      : typeof selection === 'number'
        ? byTime.get(selection)
        : undefined;
  const currency = bar?.symbol.startsWith('BINANCE.') ? 'USDT' : '元';
  const time = bar ? barLabelTime(bar.time, bar.duration) : undefined;
  const selectedTime = bubbleTime ?? selection;
  const column =
    typeof selectedTime === 'number'
      ? levelsByTime.get(selectedTime)
      : undefined;
  const level =
    column && pointerPrice !== null
      ? column.levels.find(
          (row) => Math.abs(row.price - pointerPrice) <= column.step / 2,
        )
      : undefined;
  const gexRow =
    gexSnapshot && hoveredGexStrike !== null
      ? gexByStrike.get(hoveredGexStrike)
      : undefined;
  const gexBasis = gexSnapshot ? gexSnapshot.future - gexSnapshot.spot : 0;
  const gexWallTag =
    gexSnapshot && gexRow
      ? gexRow.strike === gexSnapshot.callWall
        ? 'Call Wall'
        : gexRow.strike === gexSnapshot.putWall
          ? 'Put Wall'
          : null
      : null;
  const atmIvPoint = atmIv && bar ? atmIv.points.get(bar.time) : undefined;
  const atmIvTenor = useMemo(() => {
    if (!atmIvPoint || !bar) return '';
    const family = indexOptionFamily(bar.symbol);
    if (!family || bar.symbol.startsWith('BINANCE.'))
      return atmIvPoint.expiry.slice(0, 10);
    return (
      family.option +
      atmIvPoint.expiry.slice(2, 4) +
      atmIvPoint.expiry.slice(5, 7)
    );
  }, [atmIvPoint, bar]);
  const precision = pricePrecision(priceTick);
  const format = useMemo(
    () =>
      new Intl.NumberFormat('zh-CN', {
        minimumFractionDigits: precision,
        maximumFractionDigits: precision,
      }),
    [precision],
  );
  const price = (value?: number) =>
    value === undefined || !Number.isFinite(value) ? '—' : format.format(value);
  const color =
    bar && bar.close !== bar.open
      ? bar.close > bar.open
        ? 'text-[#cc3e4d] dark:text-rose-400'
        : 'text-[#248659] dark:text-emerald-400'
      : '';
  return (
    <section
      aria-label="指针行情"
      className="@container/readout shrink-0 border-b bg-card px-3 py-2 text-[11px] tabular-nums"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <div className="flex basis-full items-center gap-2 @min-[780px]/readout:basis-auto">
          <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
            {bar
              ? selection === 'latest'
                ? replay
                  ? '回放'
                  : '最新'
                : '指针'
              : '暂无数据'}
          </Badge>
          <time
            dateTime={
              time === undefined
                ? undefined
                : new Date(time * 1000).toISOString()
            }
            title={
              bar && bar.duration < 86400
                ? 'K 线结束时间 · 中国标准时间 UTC+8'
                : '中国标准时间 UTC+8'
            }
          >
            {readoutTime(time)}
          </time>
          <span className="text-[10px] text-muted-foreground">UTC+8</span>
        </div>
        <dl className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {(['open', 'high', 'low', 'close'] as const).map((key, index) => (
            <div
              key={key}
              className="flex items-baseline gap-1 whitespace-nowrap"
            >
              <dt className="text-muted-foreground">
                {['开', '高', '低', '收'][index]}
              </dt>
              <dd className={color}>{price(bar?.[key])}</dd>
            </div>
          ))}
          <div
            className="flex items-baseline gap-1 whitespace-nowrap"
            title={
              bar
                ? `成交量 ${bar.volume.toLocaleString('zh-CN')}（数据源单位）`
                : undefined
            }
          >
            <dt className="text-muted-foreground">成交量</dt>
            <dd>{readoutQuantity(bar?.volume)}</dd>
          </div>
          <div
            className="flex items-baseline gap-1 whitespace-nowrap"
            title={
              bar
                ? bar.amount == null
                  ? '成交额未提供，或该区间 Tick 数据不完整'
                  : `成交额 ${bar.amount.toLocaleString('zh-CN')} ${currency}`
                : undefined
            }
          >
            <dt className="text-muted-foreground">成交额</dt>
            <dd>
              {readoutQuantity(bar?.amount) +
                (bar?.amount != null ? currency : '')}
            </dd>
          </div>
        </dl>
        {atmIv && (
          <div
            aria-label="平值隐含波动率"
            className="flex flex-wrap items-center gap-x-1.5"
          >
            <span
              aria-hidden
              className="inline-block size-2 shrink-0 rounded-full"
              style={{ backgroundColor: atmIv.color }}
            />
            <span className="text-muted-foreground">平值隐波</span>
            <span className="font-medium">
              {atmIvPoint ? atmIvPoint.iv.toFixed(2) + '%' : '—'}
            </span>
            {atmIvTenor && (
              <span className="text-[10px] text-muted-foreground">
                {atmIvTenor}
              </span>
            )}
            {atmIv.message && !atmIvPoint && (
              <span className="text-muted-foreground" role="status">
                {atmIv.message}
              </span>
            )}
          </div>
        )}
        {footprint && (
          <div
            aria-label="足迹分笔"
            className="flex flex-wrap items-baseline gap-x-2"
          >
            <span className="font-medium">Footprint</span>
            {level && bubbleTime !== undefined && bubbleTime !== selection && (
              <time>
                {readoutTime(barLabelTime(bubbleTime, bars[0].duration))}
              </time>
            )}
            {level && (
              <span>
                {level.price.toLocaleString('zh-CN', {
                  maximumFractionDigits: 8,
                })}
              </span>
            )}
            <span className="text-[#197350] dark:text-emerald-400">
              主动卖 {level?.sell ?? '—'}
            </span>
            <span className="text-[#b23045] dark:text-rose-400">
              主动买 {level?.buy ?? '—'}
            </span>
            {level && level.unknown > 0 && <span>未知 {level.unknown}</span>}
            {footprint.message && (
              <span className="text-muted-foreground" role="status">
                {footprint.message}
              </span>
            )}
          </div>
        )}
        {gexRow && gexSnapshot && (
          <div
            aria-label="GEX 行权价敞口"
            className="flex flex-wrap items-center gap-x-2"
          >
            <span className="font-medium">GEX</span>
            <span>
              行权价{' '}
              {gexRow.strike.toLocaleString('zh-CN', {
                maximumFractionDigits: 2,
              })}
            </span>
            {Math.abs(gexBasis) > 1e-6 && (
              <span className="text-muted-foreground">
                映射 {price(gexRow.strike + gexBasis)}
              </span>
            )}
            <span
              className={
                gexRow.net !== null && gexRow.net !== 0
                  ? gexRow.net > 0
                    ? 'font-medium text-emerald-700 dark:text-emerald-400'
                    : 'font-medium text-rose-700 dark:text-rose-400'
                  : 'text-muted-foreground'
              }
            >
              净敞口 {formatGexAmount(gexRow.net)}
              {gexSnapshot.currency ?? '元'}
            </span>
            {gexWallTag && (
              <Badge variant="outline" className="px-1 py-0 text-[10px]">
                {gexWallTag}
              </Badge>
            )}
            <span className="text-muted-foreground">
              合约 {gexRow.covered}/{gexRow.contracts}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
