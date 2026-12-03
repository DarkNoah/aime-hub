// TypeScript adaptation of the user-supplied source.pine, © LonesomeTheBlue.
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.
import type { Bar } from '../../../../shared.js';
import type { IndicatorDrawing, IndicatorOverlay } from '../../types.js';
import type { SrChannelSettings } from './settings.js';

const WIDTH_WINDOW = 300;
const CHANNEL_LIMIT = 10;
const LABEL_LIMIT = 50;
const PIVOT_POINTS = 20;
const RESISTANCE_TEXT = '#f23645';
const SUPPORT_TEXT = '#00e676';

export interface SrChannel {
  upper: number;
  lower: number;
  strength: number;
}

export interface SrChannelMarker {
  index: number;
  kind: 'pivotHigh' | 'pivotLow' | 'resistanceBreak' | 'supportBreak';
}

export interface SrChannelResult extends IndicatorOverlay {
  channels: SrChannel[];
  markers: SrChannelMarker[];
}

interface ConfirmedPivot {
  level: number;
  confirmed: number;
}

type ChannelCandidate = SrChannel;

function emptyChannels(): SrChannel[] {
  return Array.from({ length: CHANNEL_LIMIT }, () => ({
    upper: 0,
    lower: 0,
    strength: 0,
  }));
}

/** Same tie rule as ta.pivothigh: equal highs on the right defer to the last one. */
function isPivotHigh(values: readonly number[], index: number, period: number) {
  const value = values[index];
  for (let offset = 1; offset <= period; offset++) {
    if (values[index - offset] > value || values[index + offset] >= value)
      return false;
  }
  return true;
}

/** Same tie rule as ta.pivotlow: equal lows on the right defer to the last one. */
function isPivotLow(values: readonly number[], index: number, period: number) {
  const value = values[index];
  for (let offset = 1; offset <= period; offset++) {
    if (values[index - offset] < value || values[index + offset] <= value)
      return false;
  }
  return true;
}

function widthAt(bars: readonly Bar[], index: number, percent: number) {
  // ta.highest(300) / ta.lowest(300) are na until a full window exists, so the
  // source cannot form channels on the first 299 loaded bars.
  if (index < WIDTH_WINDOW - 1) return NaN;
  let highest = -Infinity;
  let lowest = Infinity;
  const start = Math.max(0, index - WIDTH_WINDOW + 1);
  for (let i = start; i <= index; i++) {
    highest = Math.max(highest, bars[i].high);
    lowest = Math.min(lowest, bars[i].low);
  }
  return ((highest - lowest) * percent) / 100;
}

/** Pine get_sr_vals: grow a zone while neighbouring pivots fit its width. */
function candidatesFor(
  pivots: readonly ConfirmedPivot[],
  width: number,
): ChannelCandidate[] {
  return pivots.map((pivot) => {
    let lower = pivot.level;
    let upper = pivot.level;
    let strength = 0;
    for (const other of pivots) {
      const distance =
        other.level <= upper ? upper - other.level : other.level - lower;
      if (!(distance <= width)) continue;
      if (other.level <= upper) lower = Math.min(lower, other.level);
      else upper = Math.max(upper, other.level);
      strength += PIVOT_POINTS;
    }
    return { upper, lower, strength };
  });
}

export function calculateSrChannels(
  bars: readonly Bar[],
  settings: SrChannelSettings,
): SrChannelResult {
  const drawings: IndicatorDrawing[] = [];
  const markers: SrChannelMarker[] = [];
  let channels = emptyChannels();
  const result: SrChannelResult = {
    drawings,
    markers,
    channels,
    warnings: [],
  };
  const period = settings.pivotPeriod;
  if (!Number.isSafeInteger(period) || period < 1) {
    result.warnings!.push('支撑阻力通道：拐点周期必须为正整数。');
    return result;
  }
  if (!Number.isSafeInteger(settings.loopback) || settings.loopback < 0) {
    result.warnings!.push('支撑阻力通道：回溯周期必须为非负整数。');
    return result;
  }
  if (!Number.isFinite(settings.channelWidth) || settings.channelWidth < 0) {
    result.warnings!.push('支撑阻力通道：最大通道宽度必须为非负数。');
    return result;
  }
  if (!bars.length) return result;
  if (
    bars.some(
      (bar) => ![bar.open, bar.high, bar.low, bar.close].every(Number.isFinite),
    )
  ) {
    result.warnings!.push('支撑阻力通道：K 线价格不完整，暂不计算。');
    return result;
  }
  if (bars.length < period * 2 + 1) {
    result.warnings!.push(
      `支撑阻力通道：至少需要 ${period * 2 + 1} 根 K 线确认拐点。`,
    );
    return result;
  }

  const highSource =
    settings.pivotSource === 'co'
      ? bars.map((bar) => Math.max(bar.close, bar.open))
      : bars.map((bar) => bar.high);
  const lowSource =
    settings.pivotSource === 'co'
      ? bars.map((bar) => Math.min(bar.close, bar.open))
      : bars.map((bar) => bar.low);
  const pivots: ConfirmedPivot[] = [];
  const maxChannels = Math.min(
    CHANNEL_LIMIT - 1,
    Math.max(0, Math.floor(settings.maxChannels) - 1),
  );
  const minStrength =
    Math.max(1, Math.floor(settings.minStrength)) * PIVOT_POINTS;
  const loopback = Math.floor(settings.loopback);

  for (let i = 0; i < bars.length; i++) {
    let highPivot: number | undefined;
    let lowPivot: number | undefined;
    if (i >= period * 2) {
      const index = i - period;
      if (isPivotHigh(highSource, index, period)) highPivot = highSource[index];
      if (isPivotLow(lowSource, index, period)) lowPivot = lowSource[index];
    }
    const hasHigh = highPivot !== undefined && highPivot !== 0;
    const hasLow = lowPivot !== undefined && lowPivot !== 0;
    if (hasHigh || hasLow) {
      pivots.unshift({
        level: hasHigh ? highPivot! : lowPivot!,
        confirmed: i,
      });
      while (
        pivots.length &&
        i - pivots[pivots.length - 1].confirmed > loopback
      )
        pivots.pop();
      if (hasHigh) markers.push({ index: i - period, kind: 'pivotHigh' });
      if (hasLow) markers.push({ index: i - period, kind: 'pivotLow' });

      const width = widthAt(bars, i, settings.channelWidth);
      const candidates = candidatesFor(pivots, width);
      for (const candidate of candidates) {
        let touched = 0;
        const start = Math.max(0, i - loopback);
        for (let k = start; k <= i; k++) {
          const bar = bars[k];
          if (
            (bar.high <= candidate.upper && bar.high >= candidate.lower) ||
            (bar.low <= candidate.upper && bar.low >= candidate.lower)
          )
            touched += 1;
        }
        candidate.strength += touched;
      }

      channels = emptyChannels();
      let selected = 0;
      while (selected < CHANNEL_LIMIT) {
        let bestStrength = -1;
        let bestIndex = -1;
        for (let x = 0; x < candidates.length; x++) {
          if (
            candidates[x].strength > bestStrength &&
            candidates[x].strength >= minStrength
          ) {
            bestStrength = candidates[x].strength;
            bestIndex = x;
          }
        }
        if (bestIndex < 0) break;
        const best = candidates[bestIndex];
        channels[selected] = {
          upper: best.upper,
          lower: best.lower,
          strength: bestStrength,
        };
        // Selected pivots cannot seed another channel; they remain eligible for
        // the overlap test below, exactly as in the source.
        for (const candidate of candidates) {
          if (
            (candidate.upper <= best.upper && candidate.upper >= best.lower) ||
            (candidate.lower <= best.upper && candidate.lower >= best.lower)
          )
            candidate.strength = -1;
        }
        selected += 1;
      }
      for (let x = 0; x < CHANNEL_LIMIT - 1; x++) {
        for (let y = x + 1; y < CHANNEL_LIMIT; y++) {
          if (channels[y].strength > channels[x].strength) {
            [channels[x], channels[y]] = [channels[y], channels[x]];
          }
        }
      }
    }

    const close = bars[i].close;
    let inChannel = false;
    for (let x = 0; x <= maxChannels; x++) {
      if (close <= channels[x].upper && close >= channels[x].lower)
        inChannel = true;
    }
    if (!inChannel && i > 0) {
      const previousClose = bars[i - 1].close;
      let resistanceBroken = false;
      let supportBroken = false;
      for (let x = 0; x <= maxChannels; x++) {
        if (previousClose <= channels[x].upper && close > channels[x].upper)
          resistanceBroken = true;
        if (previousClose >= channels[x].lower && close < channels[x].lower)
          supportBroken = true;
      }
      if (resistanceBroken) markers.push({ index: i, kind: 'resistanceBreak' });
      if (supportBroken) markers.push({ index: i, kind: 'supportBreak' });
    }
  }

  const last = bars[bars.length - 1];
  for (let x = 0; x <= maxChannels; x++) {
    const channel = channels[x];
    if (channel.upper === 0) continue;
    const color =
      channel.upper > last.close && channel.lower > last.close
        ? settings.resistanceColor
        : channel.upper < last.close && channel.lower < last.close
          ? settings.supportColor
          : settings.inChannelColor;
    drawings.push({
      id: `sr-channel-${x}`,
      kind: 'box',
      from: 0,
      to: bars.length - 1,
      top: channel.upper,
      bottom: channel.lower,
      color,
      border: true,
      extendLeft: true,
      extendRight: true,
    });
  }

  const visibleMarkers = markers
    .filter((marker) =>
      marker.kind === 'pivotHigh' || marker.kind === 'pivotLow'
        ? settings.showPivots
        : settings.showBroken,
    )
    .slice(-LABEL_LIMIT);
  for (const marker of visibleMarkers) {
    const bar = bars[marker.index];
    const pivot = marker.kind === 'pivotHigh' || marker.kind === 'pivotLow';
    const high = marker.kind === 'pivotHigh' || marker.kind === 'supportBreak';
    const price = pivot
      ? marker.kind === 'pivotHigh'
        ? bar.high
        : bar.low
      : high
        ? bar.high
        : bar.low;
    drawings.push({
      id: `sr-marker-${marker.kind}-${marker.index}`,
      kind: 'label',
      from: marker.index,
      to: marker.index,
      top: price,
      bottom: price,
      color:
        marker.kind === 'pivotHigh' || marker.kind === 'supportBreak'
          ? RESISTANCE_TEXT
          : SUPPORT_TEXT,
      text:
        marker.kind === 'pivotHigh'
          ? 'H'
          : marker.kind === 'pivotLow'
            ? 'L'
            : marker.kind === 'resistanceBreak'
              ? '▲'
              : '▼',
      align: high ? 'above' : 'below',
      size: pivot ? 'small' : 'tiny',
    });
  }
  result.channels = channels;
  return result;
}
