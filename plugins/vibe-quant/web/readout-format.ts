export function pricePrecision(priceTick: number) {
  const tick = Number.isFinite(priceTick) && priceTick > 0 ? priceTick : 0.01;
  const [base, exponent = '0'] = String(tick).split('e');
  return Math.min(
    8,
    Math.max(0, (base.split('.')[1]?.length ?? 0) - Number(exponent)),
  );
}

/** The chart, visible trade times and HTML time attributes share one UTC+8 clock. */
export function beijingIso(seconds: number) {
  const local = new Date(seconds * 1000 + 8 * 3600_000);
  if (!Number.isFinite(local.getTime())) return undefined;
  return local.toISOString().slice(0, -1) + '+08:00';
}

export function readoutTime(time?: number) {
  return time === undefined
    ? '—'
    : (beijingIso(time)?.slice(0, 16).replace('T', ' ') ?? '—');
}

const quantity = new Intl.NumberFormat('zh-CN', {
  notation: 'compact',
  maximumFractionDigits: 2,
});
export function readoutQuantity(value?: number | null, currency = false) {
  if (value == null || !Number.isFinite(value) || value < 0) return '—';
  return quantity.format(value) + (currency ? '元' : '');
}
