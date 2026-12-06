import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const prefix = 'gzip-base64-v1:';

/** Compress large artifacts when it saves space, and escape the reserved prefix. */
export async function encodeArtifact(value: string): Promise<string> {
  const bytes = Buffer.byteLength(value);
  const needsEscape = value.startsWith(prefix);
  if (bytes < 1024 * 1024 && !needsEscape) return value;
  const encoded = prefix + (await compress(value)).toString('base64');
  return needsEscape || encoded.length < bytes ? encoded : value;
}

export async function decodeArtifact(
  value: string,
  limit?: number,
): Promise<string> {
  if (limit !== undefined && Buffer.byteLength(value) > limit)
    throw new Error('回测产物超过大小限制');
  if (!value.startsWith(prefix)) return value;
  const compressed = Buffer.from(value.slice(prefix.length), 'base64');
  const decoded = await decompress(compressed, { maxOutputLength: limit });
  return decoded.toString('utf8');
}
