import type { SeriesAttachedParameter } from 'lightweight-charts';
import type { GexStrike } from '../../../../gex.js';

export interface GexProfileLayer {
  strikes: readonly GexStrike[];
  basis: number;
  callWall: number | null;
  putWall: number | null;
  flip: number | null;
  currency?: 'USDT';
  futureProduct?: string;
}

export interface GexProfileBar {
  strike: number;
  chartPrice: number;
  net: number;
  covered: number;
  contracts: number;
  x: number;
  y: number;
  width: number;
  height: number;
  cy: number;
}

const signedAmount = new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 2,
  signDisplay: 'exceptZero',
});

export function formatGexAmount(n: number | null): string {
  if (n === null) return '—';
  if (Math.abs(n) >= 1e8) return signedAmount.format(n / 1e8) + '亿';
  if (Math.abs(n) >= 1e4) return signedAmount.format(n / 1e4) + '万';
  return signedAmount.format(n);
}

/** Pixel width reserved along the right edge of the main pane for GEX bars. */
export function gexProfileWidth(canvasWidth: number): number {
  if (!Number.isFinite(canvasWidth) || canvasWidth <= 0) return 0;
  return Math.min(148, Math.max(84, Math.round(canvasWidth * 0.2)));
}

function fillLeftRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.min(radius, height / 2, width);
  if (r <= 0.5) {
    ctx.beginPath();
    ctx.rect(x, y, width, height);
    return;
  }
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width, y);
  ctx.lineTo(x + width, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.arcTo(x, y + height, x, y + height - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

/** Draw right-anchored GEX strike bars extending leftward, aligned to priceToCoordinate. */
export function drawGexProfile(
  ctx: CanvasRenderingContext2D,
  host: SeriesAttachedParameter,
  layer: GexProfileLayer,
  width: number,
  height: number,
  hoveredStrike?: number | null,
): GexProfileBar[] {
  const active = layer.strikes.filter(
    (row): row is GexStrike & { net: number } =>
      row.net !== null && row.net !== 0 && Number.isFinite(row.net),
  );
  if (!active.length || width < 120 || height < 40) return [];

  const maxAbs = Math.max(...active.map((row) => Math.abs(row.net)));
  if (!(maxAbs > 0)) return [];

  const sortedCoords: number[] = [];
  for (const row of layer.strikes) {
    const y = host.series.priceToCoordinate(row.strike + layer.basis);
    if (y !== null && Number.isFinite(y)) sortedCoords.push(y);
  }
  sortedCoords.sort((a, b) => a - b);
  let minGap = Infinity;
  for (let i = 1; i < sortedCoords.length; i++) {
    const gap = sortedCoords[i] - sortedCoords[i - 1];
    if (gap > 0.5 && gap < minGap) minGap = gap;
  }
  const barHeight = Number.isFinite(minGap)
    ? Math.max(3, Math.min(16, minGap * 0.7))
    : 10;

  const zoneWidth = gexProfileWidth(width);
  const rightEdge = width - 2;
  const maxBarLength = Math.max(24, zoneWidth - 10);

  // Subtle right-edge baseline anchoring the profile strip.
  ctx.save();
  ctx.strokeStyle = 'rgba(135, 148, 139, 0.35)';
  ctx.lineWidth = 1;
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(rightEdge + 0.5, 4);
  ctx.lineTo(rightEdge + 0.5, height - 4);
  ctx.stroke();

  const bars: GexProfileBar[] = [];
  for (const row of active) {
    const chartPrice = row.strike + layer.basis;
    const cy = host.series.priceToCoordinate(chartPrice);
    if (cy === null || cy < -barHeight || cy > height + barHeight) continue;
    const barLength = Math.max(2, (Math.abs(row.net) / maxAbs) * maxBarLength);
    const x = rightEdge - barLength;
    const y = cy - barHeight / 2;
    bars.push({
      strike: row.strike,
      chartPrice,
      net: row.net,
      covered: row.covered,
      contracts: row.contracts,
      x,
      y,
      width: barLength,
      height: barHeight,
      cy,
    });
  }

  for (const bar of bars) {
    const positive = bar.net > 0;
    const isHovered = hoveredStrike === bar.strike;
    const isCallWall = layer.callWall === bar.strike;
    const isPutWall = layer.putWall === bar.strike;

    fillLeftRoundedRect(ctx, bar.x, bar.y, bar.width, bar.height, 2.5);
    ctx.fillStyle = positive
      ? isHovered
        ? 'rgba(16, 185, 129, 0.78)'
        : 'rgba(16, 185, 129, 0.44)'
      : isHovered
        ? 'rgba(244, 63, 94, 0.78)'
        : 'rgba(244, 63, 94, 0.44)';
    ctx.fill();

    if (isHovered || isCallWall || isPutWall) {
      ctx.strokeStyle = isCallWall
        ? '#2886bb'
        : isPutWall
          ? '#bd772b'
          : positive
            ? '#10b981'
            : '#f43f5e';
      ctx.lineWidth = isHovered ? 1.4 : 1;
      ctx.setLineDash([]);
      ctx.stroke();
    }
  }

  // Draw compact numeric labels on prominent or hovered bars without vertical overlap.
  if (barHeight >= 8) {
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const labeledY: number[] = [];
    const prioritized = [...bars].sort((a, b) => {
      const aHot =
        a.strike === hoveredStrike ||
        a.strike === layer.callWall ||
        a.strike === layer.putWall
          ? 1
          : 0;
      const bHot =
        b.strike === hoveredStrike ||
        b.strike === layer.callWall ||
        b.strike === layer.putWall
          ? 1
          : 0;
      if (aHot !== bHot) return bHot - aHot;
      return Math.abs(b.net) - Math.abs(a.net);
    });
    for (const bar of prioritized) {
      const ratio = Math.abs(bar.net) / maxAbs;
      const isHot =
        bar.strike === hoveredStrike ||
        bar.strike === layer.callWall ||
        bar.strike === layer.putWall;
      if (!isHot && ratio < 0.35) continue;
      if (bar.cy < 8 || bar.cy > height - 8) continue;
      if (labeledY.some((used) => Math.abs(used - bar.cy) < 12)) continue;
      const label = formatGexAmount(bar.net);
      const labelX = bar.x - 4;
      if (labelX < 44) continue;
      ctx.fillStyle = bar.net > 0 ? '#10b981' : '#f43f5e';
      ctx.fillText(label, labelX, bar.cy);
      labeledY.push(bar.cy);
    }
  }

  ctx.restore();
  return bars;
}
