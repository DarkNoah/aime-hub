import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { factorStrategySource } from '../factor-strategy.js';
import {
  builtinReferences,
  builtinVersion,
} from '../server/factors/builtins.js';
import { writeFactorBundle } from '../server/factors/bundle.js';
import { FactorError } from '../server/factors/schema.js';
import { FactorStore } from '../server/factors/store.js';
import { factorFixture } from './factor-fixture.js';

test('generated Python references resolve to unique published snapshots, including nested and pinned factors', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'factor-bundle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const builtin = builtinReferences.find(
    (row) => row.qualifiedName === 'WorldQuant Alpha101/ALPHA001',
  )!;
  const dependency = builtinVersion(builtin.version_id)!;
  const name = '趋势 "动量" \\ A';
  const id = randomUUID();
  const version = {
    ...dependency,
    id: randomUUID(),
    factor_id: id,
    source: factorStrategySource(builtin.qualifiedName),
  };
  const old = { ...version, id: randomUUID(), source: '# old' };
  const catalog = [{ id, name, version_id: version.id }, ...builtinReferences];
  const store = {
    referenceCatalog: async () => catalog,
    version: async (key: string) => {
      const found = [version, old, dependency].find((row) => row.id === key);
      if (!found) throw new FactorError('记录不存在', 404);
      return found;
    },
  };
  const source = [
    '# load_factor("注释")',
    '"""load_factor("文档字符串")"""',
    'other_module.load_factor("其他库的模型")',
    factorStrategySource(name),
    `load_factor('${id}')`,
    `load_factor(version_id='${old.id}',)`,
  ].join('\n');
  await writeFactorBundle(store, source, directory);
  const records = JSON.parse(
    await readFile(join(directory, 'factor-library.json'), 'utf8'),
  );
  assert.deepEqual(
    Object.keys(records).sort(),
    [version.id, old.id, dependency.id].sort(),
  );
  assert.deepEqual(
    new Set(records[version.id].references),
    new Set([name, id]),
  );
  assert.deepEqual(records[dependency.id].references, [builtin.qualifiedName]);
  await assert.rejects(
    writeFactorBundle(store, factorStrategySource('ALPHA001'), directory),
    /重名.*WorldQuant Alpha101\/ALPHA001/,
  );
  await assert.rejects(
    writeFactorBundle(store, factorStrategySource('未知因子'), directory),
    /找不到/,
  );
  version.source = factorStrategySource(id);
  await assert.rejects(
    writeFactorBundle(store, factorStrategySource(name), directory),
    /循环依赖/,
  );
  catalog.push({ id: randomUUID(), name, version_id: '' });
  await assert.rejects(
    writeFactorBundle(store, factorStrategySource(name), directory),
    /重名/,
  );
});

test(
  'ClickHouse rejects duplicate names on concurrent creates and renames and bundles only published versions',
  {
    skip: process.env.QUANT_FACTOR_INTEGRATION !== '1',
    timeout: 60_000,
  },
  async (t) => {
    const f = await factorFixture();
    t.after(() => f.close());
    const directory = await mkdtemp(join(tmpdir(), 'factor-name-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const draft = {
      name: '趋势 Alpha',
      source:
        'from quant_sdk import Factor\nclass Trend(Factor):\n    def compute(self, bars, params): return 1',
      parameters: {},
      description: '',
      enabled: true,
    };
    const created = await Promise.allSettled(
      ['趋势 Alpha', ' 趋势 ALPHA '].map((name) =>
        new FactorStore(f.config).save('test', { ...draft, name }),
      ),
    );
    const successes = created.flatMap((r) =>
      r.status === 'fulfilled' ? [r.value] : [],
    );
    assert.equal(successes.length, 1);
    assert.ok(
      created.some(
        (r) =>
          r.status === 'rejected' &&
          r.reason instanceof FactorError &&
          r.reason.status === 409 &&
          /名称.*已存在/.test(r.reason.message),
      ),
    );
    const factor = successes[0];
    const other = await f.records.save('test', { ...draft, name: '其他因子' });
    await assert.rejects(
      f.records.save('test', draft, other.id, other.revision),
      /名称.*已存在/,
    );
    for (const name of ['alpha001', 'WorldQuant Alpha101/ALPHA001']) {
      await assert.rejects(
        f.records.save('test', { ...draft, name }),
        /内置因子库/,
      );
    }
    await assert.rejects(
      writeFactorBundle(
        f.records,
        factorStrategySource(factor.name),
        directory,
      ),
      /尚未发布/,
    );
    const first = await f.records.publish(
      'test',
      factor.id,
      factor.revision,
      'v1',
    );
    const second = await f.records.publish(
      'test',
      factor.id,
      first.revision,
      'v2',
    );
    const [latest, pinned] = second.versions;
    await writeFactorBundle(
      f.records,
      [factor.name, factor.id, pinned.id].map(factorStrategySource).join('\n'),
      directory,
    );
    const records = JSON.parse(
      await readFile(join(directory, 'factor-library.json'), 'utf8'),
    );
    assert.deepEqual(
      Object.keys(records).sort(),
      [latest.id, pinned.id].sort(),
    );
    assert.deepEqual(
      new Set(records[latest.id].references),
      new Set([factor.name, factor.id]),
    );
    assert.deepEqual(records[pinned.id].references, [pinned.id]);
    await f.service.validate(
      [
        'from quant_sdk import Factor, load_factor',
        `trend = load_factor(${JSON.stringify(factor.name)})`,
        `assert trend.version_id == "${latest.id}"`,
        'class Composite(Factor):',
        '    def compute(self, bars, params): return trend.compute(bars, params)',
      ].join('\n'),
      {},
      new AbortController().signal,
    );
  },
);
