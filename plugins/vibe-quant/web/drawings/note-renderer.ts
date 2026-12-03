import { segmentDistance, type Point } from './model';

type Size = { width: number; height: number };
export interface NotePin extends Point {
  /** Exit toward the nearer wick tip when both directions reach the card. */
  wickDirection?: -1 | 1;
}
const FONT = '13px system-ui, sans-serif';
const PADDING = 9;
const LINE_HEIGHT = 19;
const MARGIN = 4;
const GAP = 14;
const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

interface NoteLayout extends Size {
  text: string;
  wrapWidth: number;
  maxLines: number;
  lines: string[];
}
export interface NoteCard {
  anchor: Point;
  corner: Point;
  leader: Point[];
  layout: NoteLayout;
}

function layoutText(
  text: string,
  size: Size,
  measure: (line: string) => number,
  previous?: NoteLayout,
): NoteLayout {
  const wrapWidth = Math.max(
    1,
    Math.min(204, size.width - 2 * (PADDING + MARGIN)),
  );
  const maxLines = clamp(
    Math.floor((size.height / 2 - GAP - 2 * PADDING) / LINE_HEIGHT),
    1,
    10,
  );
  if (
    previous?.text === text &&
    previous.wrapWidth === wrapWidth &&
    previous.maxLines === maxLines
  )
    return previous;

  const lines: string[] = [];
  let line = '';
  for (const char of text.replace(/\r\n?/g, '\n')) {
    if (char === '\n' || (line && measure(line + char) > wrapWidth)) {
      if (lines.length === maxLines - 1) {
        const chars = Array.from(line);
        while (chars.length && measure(chars.join('') + '…') > wrapWidth)
          chars.pop();
        line = chars.join('') + '…';
        break;
      }
      lines.push(line);
      line = '';
    }
    if (char !== '\n') line += char;
  }
  lines.push(line);
  return {
    text,
    wrapWidth,
    maxLines,
    lines,
    width: Math.min(wrapWidth, Math.max(...lines.map(measure))) + 2 * PADDING,
    height: lines.length * LINE_HEIGHT + 2 * PADDING,
  };
}

// Keep an on-screen pin's card reachable, but let off-screen notes pan out of view.
function fitCorner(
  anchor: number,
  offset: number,
  length: number,
  extent: number,
) {
  const visible = clamp(anchor, 0, extent);
  return (
    anchor - visible + clamp(visible + offset, MARGIN, extent - MARGIN - length)
  );
}

export function noteCard(
  text: string,
  anchor: NotePin,
  offset: Point | undefined,
  pane: Size,
  measure: (line: string) => number,
  previous?: NoteCard,
): NoteCard {
  const layout = layoutText(text, pane, measure, previous?.layout);
  const { width, height } = layout;
  const preferred = offset ?? {
    x: anchor.x + 24 + width <= pane.width ? 24 : -24 - width,
    y: anchor.y >= height + 20 ? -20 - height : 20,
  };
  const x = fitCorner(anchor.x, preferred.x, width, pane.width);
  let y = fitCorner(anchor.y, preferred.y, height, pane.height);
  // When dragged across the pin, leave space for the dot and its leader.
  if (
    anchor.x > x - GAP &&
    anchor.x < x + width + GAP &&
    anchor.y > y - GAP &&
    anchor.y < y + height + GAP
  ) {
    const above = anchor.y - GAP - height;
    const below = anchor.y + GAP;
    y =
      below + height > pane.height - MARGIN ||
      (above >= MARGIN && y + height / 2 < anchor.y)
        ? above
        : below;
  }
  const corner = { x, y };
  return {
    anchor,
    corner,
    leader: routeLeader(anchor, corner, layout),
    layout,
  };
}

// A nearby side needs one elbow. For a card above or below the pin, cross
// the gap between them and approach its facing edge with a second elbow.
function routeLeader(
  pin: NotePin,
  corner: Point,
  { width, height }: Size,
): Point[] {
  const right = corner.x + width,
    bottom = corner.y + height;
  const beside = corner.x - pin.x >= GAP || pin.x - right >= GAP;
  const verticalGap = Math.max(corner.y - pin.y, pin.y - bottom);
  if (beside && verticalGap < GAP * 2) {
    const centerY = corner.y + height / 2;
    const canExitBothWays =
      pin.y - (corner.y + 5) >= GAP * 0.7 && bottom - 5 - pin.y >= GAP * 0.7;
    const direction =
      canExitBothWays && pin.wickDirection
        ? pin.wickDirection
        : centerY >= pin.y
          ? 1
          : -1;
    const y = clamp(pin.y + direction * GAP, corner.y + 5, bottom - 5);
    return [
      pin,
      { x: pin.x, y },
      { x: pin.x < corner.x ? corner.x : right, y },
    ];
  }

  const edgeY = pin.y < corner.y ? corner.y : bottom;
  const bendY =
    pin.y +
    Math.sign(edgeY - pin.y) * Math.min(28, Math.abs(edgeY - pin.y) / 2);
  const inset = Math.min(10, width / 4);
  const leftPort = corner.x + inset,
    rightPort = right - inset;
  let x = clamp(pin.x, leftPort, rightPort);
  if (Math.abs(x - pin.x) < GAP) {
    // Offset the port on aligned cards so the outgoing fold stays visible.
    x = clamp(
      pin.x + (pin.x <= corner.x + width / 2 ? GAP : -GAP),
      leftPort,
      rightPort,
    );
  }
  return [pin, { x: pin.x, y: bendY }, { x, y: bendY }, { x, y: edgeY }];
}

export function hitNote(point: Point, card: NoteCard) {
  const { corner, layout, anchor, leader } = card;
  if (
    point.x >= corner.x &&
    point.x <= corner.x + layout.width &&
    point.y >= corner.y &&
    point.y <= corner.y + layout.height
  )
    return 'note-card';
  if (
    Math.hypot(point.x - anchor.x, point.y - anchor.y) <= 7 ||
    leader.some(
      (end, i) => i > 0 && segmentDistance(point, leader[i - 1], end) <= 3,
    )
  )
    return 'note-pin';
  return null;
}

export function drawNote(
  ctx: CanvasRenderingContext2D,
  text: string,
  anchor: NotePin,
  offset: Point | undefined,
  size: Size,
  color: string,
  selected: boolean,
  dark: boolean,
  previous?: NoteCard,
) {
  ctx.save();
  ctx.font = FONT;
  const card = noteCard(
    text,
    anchor,
    offset,
    size,
    (line) => ctx.measureText(line).width,
    previous,
  );
  const { corner, leader, layout } = card;
  const background = dark ? '#1e293b' : '#ffffff';
  ctx.strokeStyle = color;
  ctx.lineWidth = selected ? 2 : 1.5;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(anchor.x, anchor.y);
  for (let i = 1; i < leader.length; i++) ctx.lineTo(leader[i].x, leader[i].y);
  ctx.stroke();

  ctx.fillStyle = background;
  ctx.beginPath();
  ctx.roundRect(corner.x, corner.y, layout.width, layout.height, 5);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = dark ? '#f1f5f9' : '#1e293b';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  layout.lines.forEach((line, i) =>
    ctx.fillText(
      line,
      corner.x + PADDING,
      corner.y + PADDING + (i + 0.5) * LINE_HEIGHT,
    ),
  );
  ctx.beginPath();
  ctx.arc(anchor.x, anchor.y, selected ? 4.5 : 3.5, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.strokeStyle = background;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
  return card;
}
