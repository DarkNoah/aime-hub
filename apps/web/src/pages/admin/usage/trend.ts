import type { UsageQuery, UsageSummary } from '@aime/shared/usage';
import { dailySeries } from './format';

const palette = [
  'var(--primary)',
  'light-dark(#4783ba, #7cafe2)',
  'light-dark(#d19639, #eeb158)',
  'light-dark(#9070bb, #b49ade)',
  'light-dark(#cf6862, #ee8b87)',
  'light-dark(#319c98, #57cac2)',
  'light-dark(#959f46, #bfcb6d)',
  'light-dark(#b96392, #df91ba)',
];

export function trendColor(index: number) {
  const hue = (index * 137.508) % 360;
  return (
    palette[index] ?? `light-dark(hsl(${hue} 48% 48%), hsl(${hue} 60% 68%))`
  );
}

export function shareFormatter(locale: string) {
  const percent = new Intl.NumberFormat(locale, {
    style: 'percent',
    maximumFractionDigits: 1,
  });
  return (value: number, total: number) => {
    if (!total) return '—';
    const share = value / total;
    if (share > 0 && share < 0.001) return `<${percent.format(0.001)}`;
    if (share > 0.999 && share < 1) return `>${percent.format(0.999)}`;
    return percent.format(share);
  };
}

// Four equal ticks, with at most two significant digits per step.
export function trendScale(peak: number) {
  const step = Math.max(1, peak / 4);
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(step)) - 1);
  return Math.ceil(step / unit) * unit * 4;
}

export type TrendEntry = {
  id: string;
  label: string;
  color: string;
  tokens: number;
};

export function buildTrend(
  data: Pick<UsageSummary, 'daily' | 'userTrend'>,
  query: Pick<UsageQuery, 'from' | 'to'>,
) {
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of data.userTrend) {
    if (!name) continue;
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }

  // Keep the same stacking order for all days, without allocating empty
  // segments for every user/date combination.
  const byDate = new Map<string, TrendEntry[]>();
  const users = data.userTrend.map(
    ({ id, name, tokensByDate, totalTokens }, index) => {
      const label =
        name && duplicates.has(name) ? `${name} · ${id}` : name || id;
      const user = { id, label, color: trendColor(index), tokens: totalTokens };
      for (const [date, tokens] of Object.entries(tokensByDate)) {
        const entries = byDate.get(date) ?? [];
        entries.push({ ...user, tokens });
        byDate.set(date, entries);
      }
      return user;
    },
  );
  const days = dailySeries(data.daily, query).map((day) => ({
    ...day,
    users: byDate.get(day.date) ?? [],
  }));
  const peak = days.reduce((max, day) =>
    day.totalTokens > max.totalTokens ? day : max,
  );
  return { days, users, peak };
}
