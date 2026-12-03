import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bar } from '../shared';
import {
  moveDrawing,
  parseDrawings,
  type NoteDrawing,
} from '../web/drawings/model';

const bars: Bar[] = [100, 160, 400].map((time) => ({
  time,
  duration: 60,
  symbol: 'TEST',
  open: 10,
  close: 10,
  low: 9,
  high: 11,
  volume: 1,
}));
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

test('moving a note follows loaded candles across gaps and preserves its content', () => {
  assert.deepEqual(moveDrawing(note, 1, 2, bars), {
    ...note,
    start: { time: 400, price: 12 },
  });
  assert.deepEqual(moveDrawing(note, -10, 0, bars), {
    ...note,
    start: { time: 100, price: 10 },
  });
  const fine = { ...note, start: { time: 130, price: 10 } };
  assert.deepEqual(moveDrawing(fine, 0, -2, bars), {
    ...fine,
    start: { time: 130, price: 8 },
  });
});
