import { cryptoInputs } from './crypto-data.js';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { FactorVersion } from '../../factor-types.js';
import { FactorError } from './schema.js';
import type { FactorStore } from './store.js';

const execute = promisify(execFile);
const readReferences = `
import ast, json, sys
tree = ast.parse(sys.stdin.buffer.read().decode('utf-8'))
loaders = {'load_factor', 'quant_sdk.load_factor', 'quant_sdk.factors.load_factor'}
for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        for item in node.names:
            if item.name in ('quant_sdk', 'quant_sdk.factors') and item.asname:
                loaders.add(item.asname + '.load_factor')
    elif isinstance(node, ast.ImportFrom) and node.module == 'quant_sdk':
        for item in node.names:
            if item.name == 'factors':
                loaders.add((item.asname or item.name) + '.load_factor')
refs = []
for call in ast.walk(tree):
    if isinstance(call, ast.Call) and ast.unparse(call.func) in loaders:
        args = call.args or [kw.value for kw in call.keywords if kw.arg == 'version_id']
        if len(args) == 1 and isinstance(args[0], ast.Constant) and isinstance(args[0].value, str):
            refs.append(args[0].value)
print(json.dumps(list(dict.fromkeys(refs))))
`;

/** Python parses its own literals (including quotes, escapes and Unicode) without executing the source. */
export async function factorReferences(source: string): Promise<string[]> {
  if (!source.includes('load_factor')) return [];
  const result = execute(
    process.platform === 'win32' ? 'python' : 'python3',
    ['-I', '-S', '-c', readReferences],
    { timeout: 10_000, maxBuffer: 2_000_000 },
  );
  result.child.stdin?.on('error', () => {
    /* execFile reports interpreter failures. */
  });
  result.child.stdin?.end(source);
  return JSON.parse((await result).stdout);
}

type ReferenceStore = Pick<FactorStore, 'version' | 'referenceCatalog'>;

export async function writeFactorBundle(
  store: ReferenceStore,
  source: string,
  directory: string,
) {
  const roots = await factorReferences(source);
  if (!roots.length) return cryptoInputs([source]);
  const versions = new Map<string, FactorVersion & { references: string[] }>();
  const visiting = new Set<string>();
  let catalog:
    Awaited<ReturnType<ReferenceStore['referenceCatalog']>> | undefined;

  const resolve = async (reference: string) => {
    const key = reference.trim().toLowerCase();
    const uuid =
      key
        .match(
          /^([\da-f]{8})([\da-f]{4})([\da-f]{4})([\da-f]{4})([\da-f]{12})$/,
        )
        ?.slice(1)
        .join('-') ?? key;
    if (/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.test(uuid)) {
      // Existing version IDs keep their exact meaning, even after a rename or new publication.
      try {
        return versions.get(uuid) ?? (await store.version(uuid));
      } catch (error) {
        if (!(error instanceof FactorError) || error.status !== 404)
          throw error;
      }
    }
    catalog ??= await store.referenceCatalog();
    const byId = catalog.find((row) => row.id === uuid);
    const matches = byId
      ? [byId]
      : catalog.filter(
          (row) =>
            row.name.toLowerCase() === key ||
            row.qualifiedName?.toLowerCase() === key,
        );
    if (!matches.length)
      throw new FactorError(`找不到因子「${reference}」`, 404);
    if (matches.length > 1) {
      const qualified = matches.flatMap((row) =>
        row.qualifiedName ? [row.qualifiedName] : [],
      );
      throw new FactorError(
        `因子名称「${reference}」有重名，请使用${[...qualified, '因子 ID 或版本 ID'].join('、')}`,
        409,
      );
    }
    const id = matches[0].version_id;
    if (!id) throw new FactorError(`因子「${reference}」尚未发布`);
    return versions.get(id) ?? (await store.version(id));
  };

  const visit = async (reference: string) => {
    const version = await resolve(reference);
    if (visiting.has(version.id)) throw new FactorError('因子版本存在循环依赖');
    const existing = versions.get(version.id);
    if (existing) {
      if (!existing.references.includes(reference))
        existing.references.push(reference);
      return;
    }
    if (versions.size >= 50)
      throw new FactorError('一次运行最多引用 50 个因子版本');
    versions.set(version.id, { ...version, references: [reference] });
    visiting.add(version.id);
    for (const dependency of await factorReferences(version.source))
      await visit(dependency);
    visiting.delete(version.id);
  };
  for (const reference of roots) await visit(reference);
  await writeFile(
    join(directory, 'factor-library.json'),
    JSON.stringify(Object.fromEntries(versions)),
    { mode: 0o600 },
  );
  return cryptoInputs([
    source,
    ...Array.from(versions.values(), (row) => row.source),
  ]);
}
