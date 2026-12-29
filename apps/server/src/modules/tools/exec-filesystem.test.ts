import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isValidationError, noopObserve } from '@mastra/core/tools';
import {
  LocalFilesystem,
  Workspace,
  WORKSPACE_TOOLS,
} from '@mastra/core/workspace';
import type { createExecTool } from '../../mastra/tools/exec.js';
import { getWorkspace, userDirectory } from '../threads/workspace.js';
import { buildTools } from './registry.js';

async function run(
  workspace: Workspace,
  code: string,
  disabledTools: string[] = [],
) {
  const tools = await buildTools(['exec'], {}, { disabledTools });
  const exec = tools.exec as ReturnType<typeof createExecTool>;
  const output = await exec.execute!(
    { code, yield_time_ms: 5000, max_output_tokens: 1000 },
    { workspace, observe: noopObserve },
  );
  assert.ok(output && !isValidationError(output));
  return output;
}

function texts(output: Awaited<ReturnType<typeof run>>) {
  return output.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

test('tools and filesystem calls share a concurrency limit across unlimited batches', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'exec-batches-'));
  const workspace = new Workspace({
    filesystem: new LocalFilesystem({ basePath: root, readOnly: true }),
  });
  t.after(async () => {
    await workspace.destroy();
    await rm(root, { recursive: true, force: true });
  });
  const script = `
    import { stat } from 'node:fs/promises';
    const batch = count => Promise.all([
      stat('.'),
      ...Array.from({ length: count }, () => tools.curr_time()),
    ]);
  `;
  const output = await run(
    workspace,
    `${script}
    let completed = 0;
    for (let i = 0; i < 9; i++) completed += (await batch(31)).length;
    text(completed);
  `,
  );
  assert.equal(output.isError, undefined, texts(output));
  assert.equal(texts(output), '288');
  const overflow = await run(workspace, `${script} await batch(32);`);
  assert.equal(overflow.isError, true);
  assert.match(texts(overflow), /32 concurrent/);
});

test('stat and readdir return workspace metadata through promises and callbacks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'exec-metadata-'));
  const workspace = new Workspace({
    filesystem: new LocalFilesystem({ basePath: root, readOnly: true }),
  });
  t.after(async () => {
    await workspace.destroy();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'sub', '文字.txt'), '你好');
  await symlink('sub', join(root, 'link'));
  const output = await run(
    workspace,
    `
    import { stat, readdir } from 'fs/promises';
    const fs = await import('node:fs');
    const info = await fs.promises.stat('sub/文字.txt');
    text([info.size, info.isFile(), info.isDirectory(), info.isSymbolicLink(),
      info.mtime instanceof Date, info.mtime.getTime() === info.mtimeMs,
      info.birthtime instanceof Date, info.birthtime.getTime() === info.birthtimeMs]);
    text((await stat('sub')).isDirectory());
    text(await readdir('sub', 'utf8'));
    const entries = await fs.promises.readdir('.', { withFileTypes: true });
    text(entries.map(e => [e.name, e.isFile(), e.isDirectory(), e.isSymbolicLink()]).sort());
    const callback = (fn, ...args) => new Promise((resolve, reject) =>
      fn(...args, (error, value) => error ? reject(error) : resolve(value)));
    text((await callback(fs.stat, 'sub')).isDirectory());
    const [file] = await callback(fs.readdir, 'sub', { withFileTypes: true });
    text([file.name, file.parentPath, file.isFile(), file.isDirectory()]);
    text((await readdir('.', { recursive: true })).sort());
    const nested = await readdir('.', { recursive: true, withFileTypes: true });
    text(nested.filter(e => e.isFile()).map(e => [e.parentPath, e.name]));
    text([await stat('missing').catch(error => error.code),
      await callback(fs.readdir, 'sub/文字.txt').catch(error => error.code)]);
  `,
  );
  assert.equal(output.isError, undefined, texts(output));
  assert.deepEqual(
    texts(output)
      .split('\n')
      .map((line) => JSON.parse(line)),
    [
      [6, true, false, false, true, true, true, true],
      true,
      ['文字.txt'],
      [
        ['link', false, false, true],
        ['sub', false, true, false],
      ],
      true,
      ['文字.txt', 'sub', true, false],
      ['link', 'sub', join('sub', '文字.txt')],
      [['sub', '文字.txt']],
      ['ENOENT', 'ENOTDIR'],
    ],
  );
});

test('thread metadata uses read_file and preserves path and tool restrictions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'exec-thread-metadata-'));
  const directory = join(userDirectory(root, 'tester'), 'session');
  const workspace = getWorkspace(root, 'tester', directory);
  t.after(async () => {
    await workspace.destroy();
    await rm(root, { recursive: true, force: true });
  });
  await workspace.init();
  await writeFile(join(directory, '../shared/result.txt'), 'shared');
  await symlink(root, join(directory, 'escape'));
  const metadata = await run(
    workspace,
    `
    import fs from 'node:fs/promises';
    text((await fs.stat('../shared/result.txt')).size);
    text(await fs.readdir('../shared'));
    text([typeof tools.file_stat, typeof tools.list_files]);
  `,
  );
  assert.equal(texts(metadata), '6\n["result.txt"]\n["undefined","undefined"]');
  for (const [method, tool] of [
    ['stat', 'file_stat'],
    ['readdir', 'list_files'],
  ]) {
    for (const path of ['../../..', root, 'escape']) {
      const result = await run(
        workspace,
        `import fs from 'fs/promises'; await fs.${method}(${JSON.stringify(path)});`,
      );
      assert.equal(result.isError, true, path);
    }
    for (const excluded of ['read_file', tool]) {
      const denied = await run(
        workspace,
        `await globalThis.__execModuleCall('${method}', {path: '.'});`,
        [excluded],
      );
      assert.match(texts(denied), /unavailable/);
    }
  }
});

test('native metadata permissions and approval apply separately in custom workspaces', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'exec-metadata-permissions-'));
  await mkdir(join(root, 'private'));
  const workspace = new Workspace({
    filesystem: new LocalFilesystem({ basePath: root }),
    tools: {
      [WORKSPACE_TOOLS.FILESYSTEM.FILE_STAT]: { enabled: false },
      [WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES]: {
        requireApproval: ({ args }) =>
          args.path === 'private' && args.showHidden === true,
      },
    },
  });
  t.after(async () => {
    await workspace.destroy();
    await rm(root, { recursive: true, force: true });
  });
  const stat = await run(
    workspace,
    "import fs from 'fs/promises'; await fs.stat('.');",
  );
  assert.match(texts(stat), /unavailable/);
  const listing = await run(
    workspace,
    "import fs from 'fs/promises'; await fs.readdir('.', { recursive: true });",
  );
  assert.match(texts(listing), /approval/);
});
