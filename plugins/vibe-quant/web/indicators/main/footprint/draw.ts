import type { Logical, SeriesAttachedParameter } from 'lightweight-charts';
import type { FootprintBar } from '../../../../footprint.js';

export interface FootprintLayer {
  columns: (FootprintBar & { index: number })[];
  diameter: number;
  minimum: number;
  numbers: boolean;
}

interface Mark {
  x: number;
  y: number;
  time: number;
  price: number;
  size: number;
  buy: boolean;
}

export interface FootprintBubble extends Mark {
  radius: number;
}

export function drawFootprintBubbles(
  ctx: CanvasRenderingContext2D,
  host: SeriesAttachedParameter,
  layer: FootprintLayer,
  width: number,
  height: number,
): FootprintBubble[] {
  const scale = host.chart.timeScale(),
    spacing = scale.options().barSpacing;
  const radiusLimit = layer.diameter / 2;
  const marks: Mark[] = [];
  const frequencies = new Map<number, number>();
  let columns = 0,
    maximum = 0;
  for (const bar of layer.columns) {
    const center = scale.logicalToCoordinate(bar.index as Logical);
    if (center === null || center < 0 || center > width) continue;
    columns++;
    for (const row of bar.levels) {
      const y = host.series.priceToCoordinate(row.price);
      if (y === null || y < 0 || y > height) continue;
      for (const side of ['sell', 'buy'] as const) {
        const size = row[side];
        if (size <= 0 || size < layer.minimum) continue;
        maximum = Math.max(maximum, size);
        frequencies.set(size, (frequencies.get(size) ?? 0) + 1);
        const buy = side === 'buy';
        const offset = Math.min(spacing * 0.24, radiusLimit * 0.8);
        marks.push({
          x: center + (buy ? offset : -offset),
          y,
          time: bar.time,
          price: row.price,
          size,
          buy,
        });
      }
    }
  }
  if (!marks.length) return [];
  // In automatic mode keep small prints as points and reserve large circles
  // for the heaviest levels. A manual threshold uses the same area scale for all.
  let threshold = layer.minimum;
  if (threshold === 0) {
    let remaining = Math.max(2, Math.min(columns * 2, Math.ceil(width / 32)));
    for (const size of [...frequencies.keys()].sort((a, b) => b - a)) {
      threshold = size;
      remaining -= frequencies.get(size)!;
      if (remaining <= 0) break;
    }
  }
  const bubbles: FootprintBubble[] = [];
  for (const buy of [false, true]) {
    ctx.fillStyle = buy ? 'rgba(202,58,77,0.43)' : 'rgba(28,139,100,0.43)';
    ctx.beginPath();
    for (const m of marks) {
      if (m.buy !== buy) continue;
      if (m.size >= threshold) {
        bubbles.push({
          ...m,
          radius: Math.max(1, radiusLimit * Math.sqrt(m.size / maximum)),
        });
      } else {
        const r = 0.7 + 1.3 * Math.sqrt(m.size / threshold);
        ctx.moveTo(m.x + r, m.y);
        ctx.arc(m.x, m.y, r, 0, 2 * Math.PI);
      }
    }
    ctx.fill();
  }
  bubbles.sort((a, b) => a.size - b.size);
  ctx.setLineDash([]);
  ctx.lineWidth = 1.3;
  for (const b of bubbles) {
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.radius, 0, 2 * Math.PI);
    ctx.fillStyle = b.buy ? 'rgba(210,53,75,0.65)' : 'rgba(17,140,99,0.65)';
    ctx.strokeStyle = b.buy ? '#bd2e49' : '#107c58';
    ctx.fill();
    ctx.stroke();
  }
  if (layer.numbers) {
    ctx.font = 'bold 11px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const labels: { x: number; y: number; half: number }[] = [];
    for (let i = bubbles.length - 1; i >= 0; i--) {
      const b = bubbles[i];
      if (b.radius < 8) continue;
      const text = String(b.size),
        half = ctx.measureText(text).width / 2;
      if (
        half + 3 > b.radius ||
        labels.some(
          (l) =>
            Math.abs(l.x - b.x) < l.half + half + 3 && Math.abs(l.y - b.y) < 13,
        )
      )
        continue;
      ctx.fillStyle = '#ffffff';
      ctx.fillText(text, b.x, b.y);
      labels.push({ x: b.x, y: b.y, half });
    }
  }
  return bubbles;
}
