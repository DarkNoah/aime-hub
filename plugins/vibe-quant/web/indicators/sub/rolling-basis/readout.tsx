import { basisChangeLabel, type BasisMinute } from '../../../../rolling-basis';
import type { BasisSource } from './use-rolling-basis';

const closeTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function BasisReadout({
  source,
  minutes,
  points,
  time,
  message,
}: {
  source: BasisSource;
  minutes: number;
  points: ReadonlyMap<number, BasisMinute>;
  time?: number;
  message: string;
}) {
  const latest = time === undefined ? undefined : points.get(time);
  const prior = time === undefined ? undefined : points.get(time - 60);
  const point = latest ?? (prior?.provisional ? undefined : prior);
  const waiting = source.symbol.startsWith('KQ.m@')
    ? '等待同分钟的主力映射、合约和现货行情'
    : '等待同一分钟的期现行情';
  return (
    <div role="status" aria-label="滚动升贴水率" className="sr-only">
      {point ? (
        <>
          {point.contract} / {source.spot}，升贴水率 {point.rate.toFixed(3)}
          %，近 {minutes} 分钟 · {basisChangeLabel(point) || '窗口积累中'}。
          {point.mean !== undefined && `均值 ${point.mean.toFixed(3)}%。`}
          {point.signal} {point.provisional && '盘中暂估'}
          {!latest && `截至 ${closeTime.format((point.time + 60) * 1000)} 收盘`}
        </>
      ) : (
        message || waiting
      )}
    </div>
  );
}
