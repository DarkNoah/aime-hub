import type { GexSnapshot, GexStrike } from '../../gex.js';

export interface OptionMark {
  symbol: string;
  strike: number;
  right: 'C' | 'P';
  expiry: string;
  multiplier: number;
  price: number | null;
  oi: number | null;
  gamma?: number | null;
  iv?: number | null;
  delta?: number | null;
}

const density = (x: number) => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);

// Standard normal CDF (absolute approximation error below 8e-8).
function cdf(x: number) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const tail =
    density(x) *
    t *
    (0.31938153 +
      t *
        (-0.356563782 +
          t * (1.781477937 + t * (-1.821255978 + 1.330274429 * t))));
  return x >= 0 ? 1 - tail : tail;
}

export function expiryClose(day: string) {
  return Date.parse(day + 'T15:00:00+08:00') / 1000;
}

function quoteAt(
  forward: number,
  strike: number,
  width: number,
  right: 'C' | 'P',
) {
  const d1 = Math.log(forward / strike) / width + width / 2;
  return right === 'C'
    ? forward * cdf(d1) - strike * cdf(d1 - width)
    : strike * cdf(width - d1) - forward * cdf(-d1);
}

function impliedWidth(forward: number, option: OptionMark, years: number) {
  const { price, strike, right } = option;
  const intrinsic = Math.max(
    0,
    right === 'C' ? forward - strike : strike - forward,
  );
  if (
    price === null ||
    !Number.isFinite(price) ||
    price <= intrinsic ||
    price >= (right === 'C' ? forward : strike)
  )
    return null;
  let low = 0,
    high = 5 * Math.sqrt(years);
  if (quoteAt(forward, strike, high, right) < price) return null;
  for (let i = 0; i < 42; i++) {
    const mid = (low + high) / 2;
    if (quoteAt(forward, strike, mid, right) < price) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

// Zero discount rate. Infer each expiry's forward from up to three near-ATM
// call/put pairs. Carry is held fixed when shifting spot for Gamma and Flip.
function parityForward(options: OptionMark[], spot: number) {
  const pairs = new Map<number, Partial<Record<'C' | 'P', number>>>();
  for (const { price, strike, right } of options) {
    if (price === null || !(price > 0)) continue;
    const pair = pairs.get(strike) ?? {};
    pair[right] = price;
    pairs.set(strike, pair);
  }
  const forwards = [...pairs]
    .flatMap(([k, pair]) =>
      pair.C !== undefined && pair.P !== undefined && k + pair.C - pair.P > 0
        ? [{ strike: k, distance: Math.abs(k - spot), value: k + pair.C - pair.P }]
        : [],
    )
    .sort((a, b) => a.distance - b.distance || a.strike - b.strike)
    .slice(0, 3)
    .map((p) => p.value)
    .sort((a, b) => a - b);
  if (!forwards.length) return null;
  return (
    (forwards[Math.floor((forwards.length - 1) / 2)] +
      forwards[Math.floor(forwards.length / 2)]) /
    2
  );
}

interface Leg {
  mark: OptionMark;
  forward: number;
  width: number;
  iv: number;
  delta: number;
  gamma: number;
  exposure: number | null;
}

function atmIv(legs: Leg[]) {
  const byStrike = new Map<number, { sum: number; count: number }>();
  for (const leg of legs) {
    if (!Number.isFinite(leg.iv)) continue;
    const row = byStrike.get(leg.mark.strike) ?? { sum: 0, count: 0 };
    row.sum += leg.iv;
    row.count++;
    byStrike.set(leg.mark.strike, row);
  }
  if (!byStrike.size) return null;
  const forward = legs[0].forward;
  const strikes = [...byStrike]
    .map(([strike, { sum, count }]) => ({ strike, iv: sum / count }))
    .sort((a, b) => a.strike - b.strike);
  const i = strikes.findIndex((s) => s.strike >= forward);
  if (i < 0) return strikes[strikes.length - 1].iv;
  const hi = strikes[i],
    lo = strikes[i - 1];
  if (!lo || Math.abs(hi.strike - forward) < 1e-8) return hi.iv;
  return (
    lo.iv +
    ((hi.iv - lo.iv) * (forward - lo.strike)) / (hi.strike - lo.strike)
  );
}

/** Fast single-expiry ATM IV matching calculateGex().atmIv without computing full Greeks/Flip. */
export function calculateAtmIv(
  options: OptionMark[],
  expiry: string,
  asOf: number,
  spot: number,
  market: 'mo' | 'binance' = 'mo',
): number | null {
  const exchangeGreeks = market === 'binance';
  const expirySeconds = exchangeGreeks
    ? Date.parse(expiry) / 1000
    : expiryClose(expiry);
  const years = (expirySeconds - asOf) / (365 * 86400);
  if (!(years > 0)) return null;
  const chain = options.filter((o) => o.expiry === expiry);
  const forward = parityForward(chain, spot) ?? (exchangeGreeks ? spot : null);
  if (!forward) return null;
  const sqrtYears = Math.sqrt(years);
  const byStrike = new Map<number, OptionMark[]>();
  for (const mark of chain) {
    const list = byStrike.get(mark.strike);
    if (list) list.push(mark);
    else byStrike.set(mark.strike, [mark]);
  }
  const strikeIv = (strike: number) => {
    let sum = 0,
      count = 0;
    for (const mark of byStrike.get(strike)!) {
      if (exchangeGreeks) {
        if (
          mark.gamma == null ||
          !Number.isFinite(mark.gamma) ||
          mark.gamma < 0
        )
          continue;
        if (mark.iv != null && Number.isFinite(mark.iv) && mark.iv > 0) {
          sum += mark.iv;
          count++;
        }
      } else {
        const width = impliedWidth(forward, mark, years);
        if (width === null) continue;
        const iv = width / sqrtYears;
        if (Number.isFinite(iv)) {
          sum += iv;
          count++;
        }
      }
    }
    return count ? sum / count : null;
  };
  const strikes = [...byStrike.keys()];
  const above = strikes.filter((k) => k >= forward).sort((a, b) => a - b);
  const below = strikes.filter((k) => k < forward).sort((a, b) => b - a);
  let hi: { strike: number; iv: number } | null = null;
  for (const strike of above) {
    const iv = strikeIv(strike);
    if (iv !== null) {
      hi = { strike, iv };
      break;
    }
  }
  if (hi && Math.abs(hi.strike - forward) < 1e-8) return hi.iv * 100;
  let lo: { strike: number; iv: number } | null = null;
  for (const strike of below) {
    const iv = strikeIv(strike);
    if (iv !== null) {
      lo = { strike, iv };
      break;
    }
  }
  if (lo && hi)
    return (
      (lo.iv +
        ((hi.iv - lo.iv) * (forward - lo.strike)) / (hi.strike - lo.strike)) *
      100
    );
  const single = hi ?? lo;
  return single ? single.iv * 100 : null;
}

function wingIv(legs: Leg[], right: 'C' | 'P') {
  const wing = legs
    .filter(
      (l) =>
        l.mark.right === right &&
        Number.isFinite(l.iv) &&
        Number.isFinite(l.delta),
    )
    .sort((a, b) => a.delta - b.delta);
  const i = wing.findIndex((l) => l.delta >= 0.25);
  if (i < 0) return null;
  const hi = wing[i],
    lo = wing[i - 1];
  if (Math.abs(hi.delta - 0.25) < 1e-8) return hi.iv;
  return lo
    ? lo.iv + ((hi.iv - lo.iv) * (0.25 - lo.delta)) / (hi.delta - lo.delta)
    : null;
}

function nearestFlip(legs: Leg[], spot: number, min: number, max: number) {
  // Divide by the sum of absolute exposures, so a tail underflow or balanced
  // book cannot turn a flat zero region into a reported crossing.
  function net(ratio: number) {
    let sum = 0,
      gross = 0;
    for (const { mark, forward, width } of legs) {
      const f = forward * ratio;
      const d1 = Math.log(f / mark.strike) / width + width / 2;
      const size = ((density(d1) * f) / width) * mark.oi! * mark.multiplier;
      sum += mark.right === 'C' ? size : -size;
      gross += size;
    }
    return gross > 0 ? sum / gross : 0;
  }
  const points = [
    ...new Set([
      spot,
      ...legs.map((l) => l.mark.strike),
      ...Array.from({ length: 101 }, (_, i) => min + ((max - min) * i) / 100),
    ]),
  ].sort((a, b) => a - b);
  let prev = 0,
    prevSign = 0,
    nearest: number | null = null;
  for (const p of points) {
    const value = net(p / spot);
    if (Math.abs(value) < 1e-12) continue;
    const sign = Math.sign(value);
    if (prevSign && sign !== prevSign) {
      let lo = prev,
        hi = p;
      for (let i = 0; i < 24; i++) {
        const mid = (lo + hi) / 2;
        if (Math.sign(net(mid / spot)) === prevSign) lo = mid;
        else hi = mid;
      }
      const root = (lo + hi) / 2;
      if (nearest === null || Math.abs(root - spot) < Math.abs(nearest - spot))
        nearest = root;
    }
    prev = p;
    prevSign = sign;
  }
  return nearest;
}

export function calculateGex(
  options: OptionMark[],
  expiries: string[],
  asOf: number,
  spot: number,
  future: number,
  market: 'mo' | 'binance' = 'mo',
): GexSnapshot {
  const legs: Leg[] = [];
  const byStrike = new Map<number, GexStrike>();
  for (const expiry of expiries) {
    const exchangeGreeks = market === 'binance';
    const expirySeconds = exchangeGreeks
      ? Date.parse(expiry) / 1000
      : expiryClose(expiry);
    const years = (expirySeconds - asOf) / (365 * 86400);
    const chain = options.filter((o) => o.expiry === expiry);
    const forward =
      parityForward(chain, spot) ?? (exchangeGreeks ? spot : null);
    for (const mark of chain) {
      const row = byStrike.get(mark.strike) ?? {
        strike: mark.strike,
        net: null,
        contracts: 0,
        covered: 0,
      };
      row.contracts++;
      byStrike.set(mark.strike, row);
      if (!forward || !(years > 0)) continue;
      const width = exchangeGreeks
        ? mark.iv && mark.iv > 0
          ? mark.iv * Math.sqrt(years)
          : NaN
        : impliedWidth(forward, mark, years);
      if (width === null) continue;
      const d1 = Math.log(forward / mark.strike) / width + width / 2;
      const gamma = exchangeGreeks
        ? mark.gamma
        : (density(d1) * forward) / (width * spot * spot);
      if (gamma == null || !Number.isFinite(gamma) || gamma < 0) continue;
      const exposure =
        mark.oi !== null &&
        Number.isFinite(mark.oi) &&
        mark.oi >= 0 &&
        mark.multiplier > 0
          ? gamma * spot * spot * 0.01 * mark.oi * mark.multiplier
          : null;
      if (exposure !== null) {
        row.net = (row.net ?? 0) + (mark.right === 'C' ? exposure : -exposure);
        row.covered++;
      }
      legs.push({
        mark,
        forward,
        width,
        iv: width / Math.sqrt(years),
        delta: exchangeGreeks
          ? Math.abs(mark.delta ?? NaN)
          : cdf(mark.right === 'C' ? d1 : -d1),
        gamma,
        exposure,
      });
    }
  }
  const covered = legs.filter(
    (l): l is Leg & { exposure: number } => l.exposure !== null,
  );
  const positive = covered.filter((l) => l.exposure > 0);
  function side(right: 'C' | 'P') {
    const strikes = new Map<number, number>();
    for (const { mark, exposure } of covered)
      if (mark.right === right)
        strikes.set(mark.strike, (strikes.get(mark.strike) ?? 0) + exposure);
    const ranked = [...strikes].sort(
      (a, b) =>
        b[1] - a[1] ||
        Math.abs(a[0] - spot) - Math.abs(b[0] - spot) ||
        a[0] - b[0],
    );
    const wall = ranked[0]?.[1] > 0 ? ranked[0][0] : null;
    // A combined wall can have contributions from both expiries. Keep the
    // actual legs at the winning strike, even when both sides pick that strike.
    const contracts = positive
      .filter(({ mark }) => mark.right === right && mark.strike === wall)
      .map(({ mark, exposure }) => ({
        symbol: mark.symbol,
        expiry: mark.expiry,
        exposure: right === 'C' ? exposure : -exposure,
      }));
    return {
      sum: ranked.length
        ? ranked.reduce((total, [, size]) => total + size, 0)
        : null,
      wall,
      contracts,
    };
  }
  const call = side('C'),
    put = side('P');
  const tenor = legs.filter((l) => l.mark.expiry === expiries[0]);
  const atm = tenor
    .slice()
    .sort(
      (a, b) =>
        Math.abs(a.mark.strike - a.forward) -
          Math.abs(b.mark.strike - b.forward) ||
        a.mark.strike - b.mark.strike ||
        a.mark.right.localeCompare(b.mark.right),
    )[0];
  const nearAtmIv = atmIv(tenor);
  const callIv25 = wingIv(tenor, 'C'),
    putIv25 = wingIv(tenor, 'P');
  const strikes = positive.map((l) => l.mark.strike);
  return {
    asOf,
    spot,
    future,
    expiries,
    strikes: [...byStrike.values()].sort((a, b) => b.strike - a.strike),
    contracts: options.length,
    covered: covered.length,
    call: call.sum,
    put: put.sum === null ? null : -put.sum,
    callWall: call.wall,
    putWall: put.wall,
    callWallContracts: call.contracts,
    putWallContracts: put.contracts,
    flip:
      call.wall && put.wall && positive.every((l) => Number.isFinite(l.width))
        ? nearestFlip(
            positive,
            spot,
            Math.min(...strikes),
            Math.max(...strikes),
          )
        : null,
    atmIv: nearAtmIv !== null ? nearAtmIv * 100 : null,
    skew:
      callIv25 !== null && putIv25 !== null ? (callIv25 - putIv25) * 100 : null,
    atmGamma: atm?.gamma ?? null,
    atmContract: atm?.mark.symbol ?? null,
  };
}
