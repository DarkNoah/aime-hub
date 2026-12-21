import {
  buildPriceProfile,
  PROFILE_RANGES,
  PROFILE_SOURCE,
  profileRangeStart,
  type ProfileTrade,
  type VolumeProfileData,
} from '../volume-profile.js';
import { ClickHouseError } from './clickhouse-client.js';
import { nearIndexResolver, type CalendarLoader } from './near-index.js';
import type { TradeReader } from './trades/service.js';
import {
  DAY,
  dateAt,
  midnight,
  TradeDataError,
  type TradeDay,
} from './trades/types.js';
import type { VolumeProfileQuery } from './volume-profile.js';

type Interval = {
  contract: string;
  prints: ProfileTrade[];
  complete: boolean;
  roll: boolean;
};

// Only the two day sessions require snapshots. Do not require a weekend,
// a lunch break or the hours after the close to have its own prints.
export async function nearIndexProfile(
  symbol: string,
  query: VolumeProfileQuery,
  trades: TradeReader,
  signal: AbortSignal,
  underlying?: string,
  calendar?: CalendarLoader,
): Promise<VolumeProfileData> {
  const now = Date.now() / 1000;
  const resolve = await nearIndexResolver(
    symbol,
    underlying,
    signal,
    now,
    calendar,
  );
  const { from, to } = query;
  const span = PROFILE_RANGES[query.range];
  const intervals = new Map<number, Interval>();
  const warnings = new Set<string>();
  let failures = 0,
    count = 0;
  for (
    let day = midnight(dateAt(to - 1));
    day >= midnight(dateAt(from));
    day -= DAY
  ) {
    signal.throwIfAborted();
    const date = dateAt(day);
    const contract = resolve(date);
    const open = day + 570 * 60,
      noon = day + 690 * 60;
    const reopen = day + 780 * 60,
      close = day + 900 * 60;
    const starts = new Set<number>();
    for (const [begin, end] of [
      [open, noon],
      [reopen, close],
    ]) {
      const first = Math.max(from, begin);
      const last = Math.min(to, end);
      if (first >= last || first >= now) continue;
      for (
        let start = profileRangeStart(first, span);
        start < last;
        start += span
      )
        starts.add(start);
    }
    if (!starts.size || contract === null) continue;
    let snapshot: TradeDay | undefined;
    if (!contract)
      warnings.add('部分日期缺少交易日历或近月合约映射，相关区间留空。');
    else if (count >= 250_000)
      warnings.add('分笔数量超过单次计算上限，请缩小图表范围。');
    else {
      try {
        const dayData = await trades.readDay(contract, date, signal, {
          sessionClose: close,
          savedOnly: failures >= 3,
        });
        if (
          dayData.symbol === contract &&
          dayData.date === date &&
          dayData.trades.length
        ) {
          failures = 0;
          count += dayData.trades.length;
          if (count <= 250_000) snapshot = dayData;
          else warnings.add('分笔数量超过单次计算上限，请缩小图表范围。');
        } else failures++;
        signal.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ClickHouseError) throw error;
        failures++;
        if (warnings.size < 3)
          warnings.add(
            error instanceof TradeDataError
              ? error.message
              : `${date} ${contract} 通达信分笔读取失败。`,
          );
      }
    }
    for (const start of starts) {
      const part: Interval = intervals.get(start) ?? {
        contract: contract ?? '',
        prints: [],
        complete: true,
        roll: false,
      };
      part.roll ||= !!contract && !!part.contract && part.contract !== contract;
      const end = Math.min(start + span, to, close);
      if (!snapshot || (!snapshot.isFinal && snapshot.fetchedAt < end))
        part.complete = false;
      intervals.set(start, part);
    }
    for (const trade of snapshot?.trades ?? []) {
      // Place the 09:29 auction in the first bar and closing prints in
      // the last bar of each session, even for sub-day windows.
      let time = trade.time;
      if (time >= open - 60 && time < open) time = open;
      if (time === noon || time === close) time -= 0.001;
      if (
        time < from ||
        time >= to ||
        time < open ||
        time >= close ||
        (time >= noon && time < reopen)
      )
        continue;
      intervals.get(profileRangeStart(time, span))?.prints.push(trade);
    }
  }
  const segments: VolumeProfileData['segments'] = [];
  let missing = 0,
    rolls = 0;
  for (const [start, part] of intervals) {
    if (part.roll) {
      rolls++;
      continue;
    }
    const profile =
      part.complete &&
      buildPriceProfile(part.prints, query.rowSize, query.valueAreaVolume);
    if (!profile) {
      missing++;
      continue;
    }
    segments.push({
      start,
      end: Math.min(start + span, to),
      profile,
      contract: part.contract,
    });
  }
  segments.sort((a, b) => a.start - b.start);
  if (missing)
    warnings.add(`${missing} 个区间缺少完整的近月实际合约分笔，已留空。`);
  if (rolls) warnings.add(`${rolls} 个区间跨越近月换月，已留空。`);
  return { segments, source: PROFILE_SOURCE, warnings: [...warnings] };
}
