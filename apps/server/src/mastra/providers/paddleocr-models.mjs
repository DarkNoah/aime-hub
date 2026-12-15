import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { unpackTar } from 'modern-tar';
import yaml from 'js-yaml';

// Official PaddlePaddle archives contain matching ONNX weights and decoder dictionaries.
const modelOrigin =
  'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/';
const checksums = {
  'PP-OCRv6_tiny_det':
    'ff6ab415b0a6e0c488550f2fb5d5046f1719848df220b2dc21b56402a65bc05d',
  'PP-OCRv6_tiny_rec':
    '1e13b22717b1edd89d4cde4fda272b6c17d5b505c97c2baea99da1a3a2d54b29',
  'PP-OCRv6_small_det':
    'd218f6fbf0f1c23d2161bd6ac7f5eaa6104fa89955c09290497e31008e2618e4',
  'PP-OCRv6_small_rec':
    'd267ab077a44a0eedb1ea8f8c542d263f211de8e9d7a029bf9fcfff7e5a88fb1',
  'PP-OCRv6_medium_det':
    'c5adb0b15de1b1838934eba1dd72e7529e7d80132216c6ee6d26eba6fa054fcf',
  'PP-OCRv6_medium_rec':
    'd8cc46c7163c83a151aef8fce5856b965860df90a875029216d605b0f607eaec',
  SLANet_plus:
    '03900f9311911551226a4afca2a60d6d1ead4297aaaf2c0a89e0404c42337b77',
  'PP-DocLayout_plus-L':
    '1ee5c0c4fa2d24493e0323ff87686ef486e4db12f46644c5bdb0dfc5b6ddbbe5',
};

async function modelArchive(name) {
  const checksum = checksums[name];
  if (!checksum) throw new Error(`Unsupported local OCR model: ${name}`);
  const directory =
    process.env.PADDLEOCR_MODEL_DIR ||
    join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'paddleocr');
  const filename = `${name}_onnx_infer.tar`;
  const path = join(directory, filename);
  const valid = (bytes) =>
    createHash('sha256').update(bytes).digest('hex') === checksum;
  try {
    const cached = await readFile(path);
    if (valid(cached)) return cached;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const response = await fetch(new URL(filename, modelOrigin), {
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok)
    throw new Error(`Cannot download ${name}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!valid(bytes)) throw new Error(`Unexpected checksum for ${name}`);
  await mkdir(directory, { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return bytes;
}

export async function loadModel(name, recognition = false) {
  const entries = await unpackTar(await modelArchive(name));
  const contents = (file) => {
    const entry = entries.find(({ header }) => basename(header.name) === file);
    if (!entry?.data?.length) throw new Error(`Missing ${file} in ${name}`);
    return entry.data;
  };
  const bytes = contents('inference.onnx');
  const modelBuffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
  if (!recognition) return { modelBuffer };
  const config = yaml.load(
    new TextDecoder().decode(contents('inference.yml')),
    { schema: yaml.JSON_SCHEMA },
  );
  const charactersDictionary = config?.PostProcess?.character_dict;
  if (
    !Array.isArray(charactersDictionary) ||
    !charactersDictionary.length ||
    !charactersDictionary.every((char) => typeof char === 'string')
  )
    throw new Error(`Invalid recognition dictionary for ${name}`);
  return { modelBuffer, charactersDictionary };
}

export async function loadOcrModels(modelId) {
  const [detection, recognition] = await Promise.all([
    loadModel(`${modelId}_det`),
    loadModel(`${modelId}_rec`, true),
  ]);
  return { detection, recognition };
}
