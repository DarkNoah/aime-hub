import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  previewFile,
  TEXT_LIMIT,
} from '../apps/server/src/modules/files/service.js';
import {
  CSV_COLUMN_LIMIT,
  CSV_ROW_LIMIT,
  parseCsvPreview,
} from '../apps/web/src/components/file-manager/preview/csv.js';
import { getPreviewKind } from '../apps/web/src/components/file-manager/preview/preview-kind.js';

test('CSV selection accepts text by extension or MIME and retains source editing', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csv-preview-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const content = '\uFEFFid,name\r\n001,中文\r\n';
  await writeFile(join(root, 'orders.CSV'), content);
  const data = await previewFile(root, 'orders.CSV');
  assert.equal(getPreviewKind(data), 'csv');
  assert.equal(data.kind, 'text');
  assert.equal(data.text, content);
  assert.ok(data.version);
  for (const mime of ['Text/CSV; charset=utf-8', 'application/csv']) {
    assert.equal(getPreviewKind({ ...data, path: 'export', mime }), 'csv');
  }
  assert.equal(getPreviewKind({ ...data, path: 'orders.csv.txt' }), 'text');
  assert.equal(getPreviewKind({ ...data, path: 'orders.csv/notes' }), 'text');
  await writeFile(join(root, 'binary.csv'), Buffer.from([0, 1, 2]));
  assert.equal(getPreviewKind(await previewFile(root, 'binary.csv')), 'binary');
});

test('CSV preserves text, commas, escaped quotes, multiline fields, duplicate and missing columns', () => {
  const table = parseCsvPreview(
    '\uFEFF"id",name,name,\r\n\r\n001,"a, b","a""b","第一行\r\n第二行"\n002,  text  ,,"",=1+2\r003,',
  );
  assert.deepEqual(table, {
    header: ['id', 'name', 'name', ''],
    rows: [
      ['001', 'a, b', 'a"b', '第一行\r\n第二行'],
      ['002', '  text  ', '', '', '=1+2'],
      ['003', ''],
    ],
    columns: 5,
    limited: false,
  });
  assert.equal(parseCsvPreview('\uFEFF\n')?.columns, 0);
  assert.deepEqual(parseCsvPreview('a,b\n')?.rows, []);
  assert.equal(parseCsvPreview('id,name\n1,"unfinished'), null);
  assert.equal(parseCsvPreview('id,name\n1,"abc"def'), null);
});

test('a truncated CSV shows only complete records even when cut inside quoted fields', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csv-limit-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prefix = 'id,value\n1,complete\n';
  await writeFile(
    join(root, 'large.csv'),
    prefix + '2,"line\n' + '中'.repeat(TEXT_LIMIT) + '"',
  );
  const data = await previewFile(root, 'large.csv');
  assert.equal(data.truncated, true);
  assert.equal(data.version, undefined);
  for (const text of [
    data.text!,
    prefix,
    prefix + '2,part',
    prefix + '2,"line\n',
  ]) {
    const table = parseCsvPreview(text, data.truncated);
    assert.deepEqual(table?.rows, [['1', 'complete']]);
    assert.equal(table?.limited, true);
  }
});

test('CSV preview bounds both rows and columns', () => {
  const wide = parseCsvPreview('x,'.repeat(CSV_COLUMN_LIMIT) + 'extra\n1,2');
  assert.equal(wide?.columns, CSV_COLUMN_LIMIT);
  assert.equal(wide?.header.length, CSV_COLUMN_LIMIT);
  assert.equal(wide?.limited, true);
  assert.deepEqual(wide?.rows, [['1', '2']]);
  const tall = parseCsvPreview('x\n' + 'y\n'.repeat(CSV_ROW_LIMIT + 1));
  assert.equal(tall?.rows.length, CSV_ROW_LIMIT);
  assert.equal(tall?.limited, true);
});
