import assert from 'node:assert/strict';
import test from 'node:test';
import {
  moveDrawing,
  parseDrawings,
  type NoteDrawing,
} from '../web/drawings/model';
import { hitNote, noteCard } from '../web/drawings/note-renderer';

const note: NoteDrawing = {
  id: 'n1',
  kind: 'note',
  start: { time: 160, price: 10 },
  text: '等待回踩\n收盘再确认',
  crossPeriod: true,
  color: '#2563eb',
};

test('notes round-trip alongside older drawings and skip missing text or anchors', () => {
  const line = { id: 'line', kind: 'horizontal', price: 12 };
  const stored = [
    line,
    { ...note, text: '  ' },
    { ...note, start: null },
    note,
  ];
  assert.deepEqual(parseDrawings(JSON.stringify(stored)), [line, note]);
});

const pane = { width: 600, height: 480 };
const pin = { x: 200, y: 220 };
const measure = (line: string) => Array.from(line).length * 10;

test('saved card placement is independent of the locked candle and older notes need no offset', () => {
  const placed = { ...note, cardOffset: { x: -130, y: 40 } };
  assert.equal(moveDrawing(placed, 5, 12, []), placed);
  assert.deepEqual(parseDrawings(JSON.stringify([placed])), [placed]);
  assert.deepEqual(
    parseDrawings(JSON.stringify([{ ...note, cardOffset: { x: null, y: 9 } }])),
    [note],
  );
  const card = noteCard(note.text, pin, placed.cardOffset, pane, measure);
  assert.deepEqual(card.anchor, pin);
  assert.deepEqual(card.corner, { x: 70, y: 260 });
  assert.deepEqual(card.layout.lines, ['等待回踩', '收盘再确认']);
  assert.equal(hitNote(pin, card), 'note-pin');
  assert.equal(hitNote({ x: 82, y: 270 }, card), 'note-card');
  assert.equal(
    hitNote(
      {
        x: pin.x,
        y: (pin.y + card.leader[1].y) / 2,
      },
      card,
    ),
    'note-pin',
  );
  assert.equal(hitNote({ x: 450, y: 350 }, card), null);
  const shifted = noteCard(
    note.text,
    { x: 240, y: 200 },
    placed.cardOffset,
    pane,
    measure,
    card,
  );
  assert.deepEqual(shifted.corner, { x: 110, y: 240 });
  assert.equal(shifted.layout, card.layout);
});

test('leaders exit vertically, turn into the facing edge and only hit along the drawn route', () => {
  for (const offset of [
    { x: 90, y: -25 },
    { x: -200, y: -25 },
    { x: -30, y: -140 },
    { x: -30, y: 100 },
    { x: 130, y: -110 },
    { x: -180, y: 80 },
  ]) {
    const card = noteCard(note.text, pin, offset, pane, measure);
    const { leader, corner, layout } = card;
    const end = leader.at(-1)!;
    assert.deepEqual(leader[0], pin);
    assert.equal(leader[1].x, pin.x);
    assert.notEqual(leader[1].y, pin.y);
    assert.notEqual(leader[1].x, leader[2].x);
    assert.equal(leader[1].y, leader[2].y);
    if (leader.length === 3) {
      assert.equal(end.x, offset.x > 0 ? corner.x : corner.x + layout.width);
    } else {
      assert.equal(leader.length, 4);
      assert.equal(end.y, offset.y > 0 ? corner.y : corner.y + layout.height);
    }
    for (let i = 1; i < leader.length; i++) {
      const start = leader[i - 1],
        next = leader[i];
      assert.ok(start.x === next.x || start.y === next.y);
      assert.notDeepEqual(start, next);
      const mid = { x: (start.x + next.x) / 2, y: (start.y + next.y) / 2 };
      assert.equal(hitNote(mid, card), 'note-pin');
    }
  }
  const side = noteCard(note.text, pin, { x: 130, y: -25 }, pane, measure);
  for (const wickDirection of [-1, 1] as const) {
    const pinned = noteCard(
      note.text,
      { ...pin, wickDirection },
      { x: 130, y: -25 },
      pane,
      measure,
    );
    assert.equal(Math.sign(pinned.leader[1].y - pin.y), wickDirection);
  }
  const end = side.leader.at(-1)!;
  assert.equal(
    hitNote({ x: (pin.x + end.x) / 2, y: (pin.y + end.y) / 2 }, side),
    null,
  );
});

test('card text wraps, the pin stays exposed, and edge placements remain on the chart', () => {
  const text = '测'.repeat(45) + '\n\n目标价';
  const card = noteCard(text, pin, { x: -40, y: -20 }, pane, measure);
  assert.equal(card.layout.lines.join(''), '测'.repeat(45) + '目标价');
  assert.ok(card.layout.lines.includes(''));
  assert.equal(hitNote(pin, card), 'note-pin');
  for (const edge of [
    { x: 2, y: 2 },
    { x: 598, y: 478 },
  ]) {
    const atEdge = noteCard(text, edge, undefined, pane, measure);
    assert.ok(
      atEdge.corner.x >= 0 &&
        atEdge.corner.x + atEdge.layout.width <= pane.width,
    );
    assert.ok(
      atEdge.corner.y >= 0 &&
        atEdge.corner.y + atEdge.layout.height <= pane.height,
    );
    assert.equal(hitNote(edge, atEdge), 'note-pin');
  }
  const long = noteCard('字'.repeat(1000), pin, undefined, pane, measure);
  assert.ok(long.layout.lines.at(-1)?.endsWith('…'));
});
