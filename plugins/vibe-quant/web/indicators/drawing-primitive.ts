// Adapted from stock-rl's SMC rendering, © LuxAlgo, CC BY-NC-SA 4.0.
// https://creativecommons.org/licenses/by-nc-sa/4.0/
import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  Logical,
  SeriesAttachedParameter,
} from 'lightweight-charts';
import {
  drawFootprintBubbles,
  type FootprintBubble,
  type FootprintLayer,
} from './main/footprint/draw';
import {
  drawGexProfile,
  gexProfileWidth,
  type GexProfileBar,
  type GexProfileLayer,
} from './main/gex/draw';
import type { IndicatorDrawing } from './types';

type DrawTarget = Parameters<IPrimitivePaneRenderer['draw']>[0];

/** Draw on the attached series pane without introducing timestamps or price bounds. */
export class IndicatorDrawingPrimitive implements ISeriesPrimitive {
  private attachedTo?: SeriesAttachedParameter;
  private footprint?: FootprintLayer;
  private bubbles: FootprintBubble[] = [];
  private gexProfile?: GexProfileLayer;
  private gexBars: GexProfileBar[] = [];
  private hoveredGexStrike: number | null = null;
  private drawings: IndicatorDrawing[] = [];
  private snapshotLevels: IndicatorDrawing[] = [];
  private readonly views: IPrimitivePaneView[] = [
    {
      zOrder: () => 'normal',
      renderer: () => ({
        drawBackground: (target) => this.draw(target, true),
        draw: (target) => this.draw(target, false),
      }),
    },
  ];

  attached(parameter: SeriesAttachedParameter) {
    this.attachedTo = parameter;
  }
  detached() {
    this.attachedTo = undefined;
  }
  paneViews() {
    return this.views;
  }
  hitTest(x: number, y: number) {
    const b = this.bubbles.findLast(
      (b) => (x - b.x) ** 2 + (y - b.y) ** 2 <= b.radius ** 2,
    );
    if (b) {
      return {
        externalId: 'footprint:' + b.time + ':' + b.price,
        zOrder: 'normal' as const,
        hitTestPriority: 2,
        distance: 0,
      };
    }
    const gex = this.gexBars.find(
      (bar) =>
        x >= bar.x - 4 &&
        x <= bar.x + bar.width + 4 &&
        y >= bar.y - 2 &&
        y <= bar.y + bar.height + 2,
    );
    return gex
      ? {
          externalId: 'gex:' + gex.strike,
          zOrder: 'normal' as const,
          hitTestPriority: 2,
          distance: 0,
        }
      : null;
  }
  setDrawings(
    drawings: IndicatorDrawing[],
    footprint?: FootprintLayer,
    gexProfile?: GexProfileLayer,
  ) {
    this.footprint = footprint;
    this.bubbles = [];
    this.gexProfile = gexProfile;
    this.gexBars = [];
    this.drawings = drawings;
    this.snapshotLevels = drawings.filter((d) => d.rightEdgeLabel);
    this.attachedTo?.requestUpdate();
  }
  setHoveredGexStrike(strike: number | null) {
    if (!this.gexProfile || this.hoveredGexStrike === strike) return;
    this.hoveredGexStrike = strike;
    this.attachedTo?.requestUpdate();
  }
  autoscaleInfo(_start: number, end: number) {
    const levels = this.snapshotLevels
      .filter((d) => d.from <= end)
      .map((d) => d.top);
    return levels.length
      ? {
          priceRange: {
            minValue: Math.min(...levels),
            maxValue: Math.max(...levels),
          },
        }
      : null;
  }

  private draw(target: DrawTarget, background: boolean) {
    const attached = this.attachedTo;
    if (!attached) return;
    const scale = attached.chart.timeScale();
    const coordinate = (index: number) => {
      if (!Number.isFinite(index)) return null;
      const whole = Math.floor(index);
      const start = scale.logicalToCoordinate(whole as Logical);
      if (start === null || whole === index) return start;
      const end = scale.logicalToCoordinate((whole + 1) as Logical);
      return end === null ? null : start + (end - start) * (index - whole);
    };
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, mediaSize.width, mediaSize.height);
      ctx.clip();
      if (this.gexProfile && background)
        this.gexBars = drawGexProfile(
          ctx,
          attached,
          this.gexProfile,
          mediaSize.width,
          mediaSize.height,
          this.hoveredGexStrike,
        );
      if (this.footprint && !background)
        this.bubbles = drawFootprintBubbles(
          ctx,
          attached,
          this.footprint,
          mediaSize.width,
          mediaSize.height,
        );
      let lastMarkerX = -Infinity;
      let lastLabelRight = -Infinity;
      const rightLabels: number[] = [];
      const arrowRight = { above: -Infinity, below: -Infinity };
      for (const drawing of this.drawings) {
        if (background && drawing.kind !== 'box') continue;
        const x1 = drawing.extendLeft ? 0 : coordinate(drawing.from);
        const x2 = drawing.extendRight
          ? mediaSize.width
          : coordinate(drawing.to);
        const y1 = attached.series.priceToCoordinate(drawing.top);
        const y2 = attached.series.priceToCoordinate(drawing.bottom);
        if (x1 === null || x2 === null || y1 === null || y2 === null) continue;
        if (drawing.rightEdgeLabel && x1 > mediaSize.width) continue;
        if (Math.max(x1, x2) < -200 || Math.min(x1, x2) > mediaSize.width + 200)
          continue;
        if (background) {
          ctx.fillStyle = drawing.color;
          const left = Math.min(x1, x2),
            top = Math.min(y1, y2);
          const width = Math.abs(x2 - x1),
            height = Math.abs(y2 - y1);
          ctx.fillRect(left, top, width, height);
          if (drawing.border) {
            ctx.strokeStyle = drawing.color;
            ctx.setLineDash([]);
            ctx.lineWidth = 1;
            ctx.strokeRect(left, top, width, height);
          }
          continue;
        }
        if (drawing.kind === 'marker') {
          if (x1 < 0 || x1 > mediaSize.width || x1 - lastMarkerX < 11) continue;
          lastMarkerX = x1;
          const direction = drawing.align === 'below' ? 1 : -1;
          const tip = y1 + direction * 4;
          ctx.beginPath();
          ctx.moveTo(x1 - 4, tip + direction * 6);
          ctx.lineTo(x1, tip);
          ctx.lineTo(x1 + 4, tip + direction * 6);
          if (drawing.markerShape !== 'chevron') ctx.closePath();
          ctx.setLineDash([]);
          ctx.lineWidth = 1.5;
          if (drawing.markerShape === 'triangle') {
            ctx.fillStyle = drawing.color;
            ctx.fill();
          } else {
            ctx.strokeStyle = drawing.color;
            ctx.stroke();
          }
          continue;
        }
        if (drawing.kind === 'line') {
          ctx.strokeStyle = drawing.color;
          ctx.lineWidth = drawing.lineWidth ?? 1;
          ctx.setLineDash(
            drawing.style === 'dashed'
              ? [5, 4]
              : drawing.style === 'dotted'
                ? [1, 3]
                : [],
          );
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
        }
        if (!drawing.text) continue;
        if (
          drawing.clampLabel &&
          (Math.min(x1, x2) > mediaSize.width || Math.max(x1, x2) < 0)
        )
          continue;
        const x = coordinate(drawing.labelIndex ?? drawing.from);
        const y = attached.series.priceToCoordinate(
          drawing.labelPrice ?? drawing.top,
        );
        if (x === null || y === null) continue;
        const size =
          drawing.size === 'normal' ? 14 : drawing.size === 'small' ? 12 : 10;
        ctx.font = `${size}px Arial, sans-serif`;
        ctx.fillStyle =
          drawing.kind === 'box' ? drawing.color.slice(0, 7) : drawing.color;
        ctx.textAlign = drawing.align === 'left' ? 'left' : 'center';
        ctx.textBaseline =
          drawing.align === 'below'
            ? 'top'
            : drawing.align === 'left'
              ? 'middle'
              : 'bottom';
        const maxWidth = Math.max(1, mediaSize.width - 12);
        const halfWidth =
          Math.min(ctx.measureText(drawing.text).width, maxWidth) / 2;
        if (drawing.candleArrow) {
          if (x < 0 || x > mediaSize.width || y < 0 || y > mediaSize.height)
            continue;
          const side = drawing.align === 'below' ? 'below' : 'above';
          const direction = side === 'below' ? 1 : -1;
          const room = direction > 0 ? mediaSize.height - y : y;
          const gap = Math.min(30, room - size - 3);
          if (gap < 12) continue;
          const textX = Math.max(
            halfWidth + 3,
            Math.min(x, mediaSize.width - halfWidth - 3),
          );
          if (drawing.avoidOverlap && textX - halfWidth < arrowRight[side] + 5)
            continue;
          arrowRight[side] = textX + halfWidth;
          const tip = y + 2 * direction;
          const base = tip + 5 * direction;
          const textY = y + gap * direction;
          ctx.strokeStyle = ctx.fillStyle = drawing.color;
          ctx.setLineDash([]);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(textX, textY - 2 * direction);
          ctx.lineTo(x, base);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(x, tip);
          ctx.lineTo(x - 3, base);
          ctx.lineTo(x + 3, base);
          ctx.closePath();
          ctx.fill();
          ctx.fillText(drawing.text, textX, textY, maxWidth);
          continue;
        }
        if (drawing.avoidOverlap) {
          if (
            x - halfWidth < Math.max(0, lastLabelRight + 5) ||
            x + halfWidth > mediaSize.width
          )
            continue;
          lastLabelRight = x + halfWidth;
        }
        const rightInset =
          this.gexProfile && this.gexProfile.strikes.length > 0
            ? gexProfileWidth(mediaSize.width) + 8
            : 6;
        const labelX = drawing.clampLabel
          ? Math.max(
              halfWidth + 6,
              drawing.rightEdgeLabel
                ? mediaSize.width - halfWidth - rightInset
                : Math.min(
                    mediaSize.width - halfWidth - 6,
                    mediaSize.width / 2,
                    x,
                  ),
            )
          : x;
        if (drawing.clampLabel) ctx.textAlign = 'center';
        const textX = labelX + (drawing.align === 'left' ? 3 : 0);
        const pointer =
          drawing.labelPointer &&
          drawing.labelBackground &&
          drawing.align !== 'left';
        const labelGap = pointer ? 12 : 3;
        let textY =
          y +
          (drawing.align === 'below'
            ? labelGap
            : drawing.align === 'left'
              ? 0
              : -labelGap);
        if (drawing.rightEdgeLabel) {
          const slots = [0, 1, -1, 2, -2, 3, -3].map((offset) =>
            Math.min(
              mediaSize.height - 2,
              Math.max(size + 2, textY + offset * (size + 3)),
            ),
          );
          textY =
            slots.find((candidate) =>
              rightLabels.every(
                (used) => Math.abs(used - candidate) >= size + 2,
              ),
            ) ?? textY;
          rightLabels.push(textY);
        }
        if (drawing.labelBackground) {
          const textWidth = ctx.measureText(drawing.text).width;
          const left = ctx.textAlign === 'left' ? textX : textX - textWidth / 2;
          const top =
            ctx.textBaseline === 'top'
              ? textY
              : ctx.textBaseline === 'middle'
                ? textY - size / 2
                : textY - size;
          const textColor = ctx.fillStyle;
          ctx.fillStyle = drawing.labelBackground;
          if (pointer) {
            const badgeLeft = left - 4;
            const badgeRight = left + textWidth + 4;
            const badgeTop = top - 2;
            const badgeBottom = top + size + 2;
            // A single pentagonal badge: the entire edge forms the arrowhead.
            // Keep the tip at the candle and the text inside the rectangle.
            ctx.beginPath();
            if (drawing.align === 'below') {
              ctx.moveTo(textX, y + 2);
              ctx.lineTo(badgeRight, badgeTop);
              ctx.lineTo(badgeRight, badgeBottom);
              ctx.lineTo(badgeLeft, badgeBottom);
              ctx.lineTo(badgeLeft, badgeTop);
            } else {
              ctx.moveTo(badgeLeft, badgeTop);
              ctx.lineTo(badgeRight, badgeTop);
              ctx.lineTo(badgeRight, badgeBottom);
              ctx.lineTo(textX, y - 2);
              ctx.lineTo(badgeLeft, badgeBottom);
            }
            ctx.closePath();
            ctx.fill();
          } else ctx.fillRect(left - 3, top - 2, textWidth + 6, size + 4);
          ctx.fillStyle = textColor;
        }
        if (drawing.clampLabel)
          ctx.fillText(drawing.text, textX, textY, maxWidth);
        else ctx.fillText(drawing.text, textX, textY);
      }
      ctx.restore();
    });
  }
}
