import { z } from 'zod';
import { continuousFamily, isNearIndex, type Engine } from '../shared.js';
import {
  buildPriceProfile,
  PROFILE_RANGES,
  PROFILE_SOURCE,
  PROFILE_DAY,
  PROFILE_LIMIT,
  profileRangeStart,
  type VolumeProfileData,
} from '../volume-profile.js';
import { nearIndexProfile } from './near-index-profile.js';
import { ClickHouseClient, ClickHouseError } from './clickhouse-client.js';
import { readContractSpans, type ContractSpan } from './contract-spans.js';
import type { TradeReader } from './trades/service.js';
import { tradeInstrument } from './trades/symbols.js';
import {
  DAY,
  TradeDataError,
  dateAt,
  midnight,
  type TradeDay,
  type TradePrint,
} from './trades/types.js';

export const volumeProfileQuery = z
  .object({
    from: z.coerce.number().int().nonnegative(),
    to: z.coerce.number().int().positive(),
    range: z.enum(
      Object.keys(PROFILE_RANGES) as [
        keyof typeof PROFILE_RANGES,
        ...Array<keyof typeof PROFILE_RANGES>,
      ],
    ),
    rowSize: z.coerce.number().int().min(2).max(200).default(30),
    valueAreaVolume: z.coerce.number().min(1).max(100).default(70),
  })
  .refine(
    (q) =>
      q.to > q.from &&
      q.to - q.from <= 60 * PROFILE_DAY &&
      q.to - q.from <= PROFILE_LIMIT * PROFILE_RANGES[q.range] &&
      profileRangeStart(q.from, PROFILE_RANGES[q.range]) === q.from,
  );
export type VolumeProfileQuery = z.infer<typeof volumeProfileQuery>;
/** All civil days touched by a range must have complete source pagination.
 * A current-day snapshot covers only its observed prefix, never later time.
 */
export function profilesFromTrades(
  days: readonly TradeDay[],
  query: VolumeProfileQuery,
  mappings?: ReadonlyMap<number, ContractSpan>,
): VolumeProfileData {
  const result: VolumeProfileData = {
    segments: [],
    source: PROFILE_SOURCE,
    warnings: [],
  };
  const span = PROFILE_RANGES[query.range];
  const byDate = new Map(days.map((day) => [day.date, day]));
  const groups = new Map<number, TradePrint[]>();
  for (const day of days)
    for (const trade of day.trades) {
      if (trade.time < query.from || trade.time >= query.to) continue;
      const start = profileRangeStart(trade.time, span);
      const group = groups.get(start) ?? [];
      group.push(trade);
      groups.set(start, group);
    }
  let skipped = 0;
  for (let start = query.from; start < query.to; start += span) {
    const end = Math.min(start + span, query.to);
    const group = groups.get(start) ?? [];
    if (mappings) {
      const run = mappings.get(start);
      if (!run) continue;
      // TDX timestamps are whole seconds. The closing print can be stamped
      // 15:00:00 when the final mapped quote is at 14:59:59.964.
      const first = Math.floor(run.from);
      const last = Math.ceil(run.to);
      if (group.some(({ time }) => time < first || time > last)) continue;
    }
    let covered = true;
    for (let at = midnight(dateAt(start)); at < end; at += DAY) {
      const day = byDate.get(dateAt(at));
      if (!day || (!day.isFinal && day.fetchedAt < Math.min(end, at + DAY)))
        covered = false;
    }
    if (!covered) {
      skipped++;
      continue;
    }
    const profile = buildPriceProfile(
      group,
      query.rowSize,
      query.valueAreaVolume,
    );
    if (profile) result.segments.push({ start, end, profile });
  }
  if (skipped)
    result.warnings.push(`${skipped} 个区间的通达信分笔尚未齐全，暂不绘制。`);
  if (!result.segments.length && !skipped)
    result.warnings.push('所选范围暂无可用的通达信分笔成交。');
  return result;
}

async function contractProfile(
  symbol: string,
  query: VolumeProfileQuery,
  trades: TradeReader,
  signal: AbortSignal,
  mappings?: ReadonlyMap<number, ContractSpan>,
) {
  tradeInstrument(symbol);
  const days: TradeDay[] = [],
    warnings: string[] = [];
  let count = 0;
  // Keep the newest complete intervals when older days are missing or exceed the budget.
  const firstDay = midnight(dateAt(query.from));
  for (let at = midnight(dateAt(query.to - 1)); at >= firstDay; at -= DAY) {
    signal.throwIfAborted();
    try {
      const day = await trades.readDay(symbol, dateAt(at), signal);
      count += day.trades.length;
      if (count > 250_000) {
        warnings.push('分笔数量超过单次计算上限，请缩小图表范围查看更多日期。');
        break;
      }
      days.push(day);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ClickHouseError) throw error;
      warnings.push(
        error instanceof TradeDataError
          ? error.message
          : `${dateAt(at)} 通达信分笔读取失败，请稍后重试。`,
      );
      // Repeated source failures should not fan out across sixty historical dates.
      if (warnings.length >= 3) break;
    }
  }
  const result = profilesFromTrades(days.reverse(), query, mappings);
  result.warnings = [...new Set([...warnings, ...result.warnings])];
  return result;
}

export async function readVolumeProfile(
  client: ClickHouseClient,
  _engine: Engine,
  symbol: string,
  query: VolumeProfileQuery,
  trades: TradeReader,
  signal: AbortSignal = new AbortController().signal,
  underlying?: string,
): Promise<VolumeProfileData> {
  const empty = (message: string): VolumeProfileData => ({
    segments: [],
    source: PROFILE_SOURCE,
    warnings: [message],
  });
  const timeout = AbortSignal.timeout(55_000);
  const sourceSignal = AbortSignal.any([signal, timeout]);
  const family = continuousFamily(symbol);
  if (symbol.startsWith('KQ.') && !family)
    return empty('加权指数没有单一成交明细，无法计算成交量分布。');
  try {
    sourceSignal.throwIfAborted();
    if (!family)
      return await contractProfile(symbol, query, trades, sourceSignal);
    if (isNearIndex(symbol))
      return await nearIndexProfile(
        symbol,
        query,
        trades,
        sourceSignal,
        underlying,
      );
    const spans = await readContractSpans(client, symbol, query.from, query.to);
    const contracts = [...new Set(spans.map((s) => s.underlying))].filter(
      (s) => s.startsWith(family) && /^\d+$/.test(s.slice(family.length)),
    );
    if (!contracts.length)
      return empty('所选范围缺少历史合约映射，无法读取对应分笔。');
    if (contracts.length > 8)
      return empty('所选范围跨越过多合约，请缩小图表范围。');
    const result: VolumeProfileData = {
      segments: [],
      source: PROFILE_SOURCE,
      warnings: [],
    };
    const span = PROFILE_RANGES[query.range];
    const byContract = new Map<string, Map<number, ContractSpan>>();
    for (let start = query.from; start < query.to; start += span) {
      const end = Math.min(start + span, query.to);
      const overlapping = spans.filter((s) => s.from < end && s.to >= start);
      if (overlapping.length !== 1) continue;
      const run = overlapping[0];
      if (!contracts.includes(run.underlying)) continue;
      if (span < DAY && (run.from > start || run.to < end)) continue;
      const intervals =
        byContract.get(run.underlying) ?? new Map<number, ContractSpan>();
      intervals.set(start, run);
      byContract.set(run.underlying, intervals);
    }
    for (const [contract, intervals] of byContract) {
      const starts = [...intervals.keys()];
      const scoped = {
        ...query,
        from: starts[0],
        to: Math.min(starts.at(-1)! + span, query.to),
      };
      const data = await contractProfile(
        contract,
        scoped,
        trades,
        sourceSignal,
        intervals,
      );
      result.segments.push(...data.segments);
      result.warnings.push(...data.warnings);
    }
    result.segments.sort((a, b) => a.start - b.start);
    result.warnings = [
      ...new Set([
        ...result.warnings,
        '主连仅显示历史映射完整且未跨换月的区间。',
      ]),
    ];
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) return empty('分笔读取超时，请缩小图表范围后重试。');
    if (error instanceof TradeDataError) return empty(error.message);
    if (
      error instanceof ClickHouseError &&
      [60, 497, 158, 159, 164].includes(error.code)
    )
      return empty(
        '通达信分笔表不可读或查询超限，请检查存储权限或缩小图表范围。',
      );
    throw error;
  }
}
