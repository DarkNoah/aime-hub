import sharp from 'sharp';
import { withAbortSignal } from '../../../lib/abort.js';
import { inspectImageFile } from '../binary-file.js';
import { FileContentError } from './types.js';

const maxPixels = 8_294_400;
const mib = 1024 * 1024;
const maxBytes = 5 * mib;

// These tools send one image, with the provider's default detail level.
// See README.md for the source of each model-specific limit.
function imageLimits(reference = '') {
  const model = reference.slice(reference.indexOf('/') + 1).toLowerCase();
  // Qwen4-35B has a total pixel budget (16,777,216) above the shared cap.
  if (/qwen[-_.]?4[-_.]?35b/.test(model)) return { longSide: Infinity };
  if (/gpt-6\b|gpt-5\.6\b/.test(model)) return { longSide: 65_535 };
  if (/gpt-5\.5\b/.test(model)) return { longSide: 6000 };
  if (/gpt-5\.4\b/.test(model)) return { longSide: 2048, patches: 2500 };
  if (/gpt-4\.1-mini\b|gpt-5\.2\b/.test(model)) return { longSide: 2048 };
  if (/gpt-4o\b|gpt-4\.1\b|gpt-5\.1\b/.test(model))
    return { longSide: 2048, shortSide: 768 };
  if (/gpt-[45]\b/.test(model)) return { longSide: 2048 };
  // DeepSeek's single-image limit also provides a fallback for unknown models.
  return { longSide: 8192 };
}

/** Largest integer long edge that fits, including rounding and partial 32px patches. */
export function modelImageSize(
  width: number,
  height: number,
  reference?: string,
) {
  const limits = imageLimits(reference);
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const other = (edge: number) =>
    Math.max(1, Math.round((edge * short) / long));
  let low = 1;
  let high = Math.min(long, limits.longSide);
  while (low < high) {
    const edge = Math.ceil((low + high) / 2);
    const side = other(edge);
    if (
      edge * side > maxPixels ||
      (limits.shortSide && side > limits.shortSide) ||
      (limits.patches &&
        Math.ceil(edge / 32) * Math.ceil(side / 32) > limits.patches)
    )
      high = edge - 1;
    else low = edge;
  }
  return width >= height
    ? { width: low, height: other(low) }
    : { width: other(low), height: low };
}

type Source = ReturnType<typeof inspectImageFile>;

// Work from the same decoded pixels at every quality level. Only reduce the
// resolution further if changing the encoder quality alone cannot meet 5 MiB.
async function encodeImage(
  input: Buffer,
  source: Source,
  target: { width: number; height: number },
  signal: AbortSignal,
) {
  const image = sharp(input, { pages: 1 });
  const meta = await image.metadata();
  signal.throwIfAborted();
  const longest = Math.max(target.width, target.height);
  const { data, info } = await image
    .rotate()
    .resize(longest, longest, { fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .raw()
    .timeout({ seconds: 30 })
    .toBuffer({ resolveWithObject: true });
  signal.throwIfAborted();
  const { width, height, channels } = info;
  const pixels = () => sharp(data, { raw: { width, height, channels } });
  const encode = async () => {
    // Keep flat colours and text lossless when possible.
    if (source.mimeType === 'image/png' || source.mimeType === 'image/gif') {
      const png = await pixels().png().toBuffer();
      signal.throwIfAborted();
      if (png.length <= maxBytes) return png;
    }
    const alpha = channels === 4;
    // WebP and JPEG have their own encoder limits on the longest edge.
    let edge = Math.min(Math.max(width, height), alpha ? 16_383 : 65_500);
    let quality = 92;
    // Reserve the last two attempts for shrinking high-entropy images,
    // especially WebP with a large lossless alpha channel.
    for (let attempt = 0; attempt < 6; attempt++) {
      signal.throwIfAborted();
      const frame = pixels().resize(edge, edge, {
        fit: 'inside',
        withoutEnlargement: true,
      });
      const buffer = await (
        alpha ? frame.webp({ quality }) : frame.jpeg({ quality })
      ).toBuffer();
      if (buffer.length <= maxBytes) return buffer;
      if (quality > 60) {
        const excess = 1 - maxBytes / buffer.length;
        quality = Math.max(60, quality - Math.max(12, Math.ceil(excess * 35)));
      } else {
        edge = Math.max(
          1,
          Math.floor(edge * Math.sqrt(maxBytes / buffer.length) * 0.9),
        );
      }
    }
    throw new Error('Image exceeds the encoded byte limit');
  };
  const bytes = await encode();
  signal.throwIfAborted();
  const output = inspectImageFile(bytes, source.fileName);
  const notices: string[] = [];
  const swapped = (meta.orientation ?? 1) >= 5;
  const originalWidth = swapped ? source.height : source.width;
  const originalHeight = swapped ? source.width : source.height;
  if (output.width !== originalWidth || output.height !== originalHeight)
    notices.push(
      `图片已等比缩放（${originalWidth} × ${originalHeight} → ${output.width} × ${output.height} 像素），未裁剪。`,
    );
  if (input.length > maxBytes)
    notices.push(
      `图片已压缩（${(input.length / mib).toFixed(2)} → ${(bytes.length / mib).toFixed(2)} MiB）。`,
    );
  if ((meta.pages ?? 1) > 1) notices.push('动图仅提供第一帧。');
  return { bytes, output, notice: notices.join('') };
}

/** Prepare only the multimodal copy. The source file and OCR input are unchanged. */
export async function prepareModelImage(
  input: Buffer,
  source: Source,
  reference: string | undefined,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const target = modelImageSize(source.width, source.height, reference);
  if (
    target.width === source.width &&
    target.height === source.height &&
    input.length <= maxBytes
  )
    return { bytes: input, output: source, notice: undefined };
  try {
    return await withAbortSignal(signal, () =>
      encodeImage(input, source, target, signal),
    );
  } catch {
    signal.throwIfAborted();
    throw new FileContentError(
      'IMAGE_PROCESSING_FAILED',
      '图片缩放或压缩失败，请检查图片，或设置 image_base64=false 仅提取 OCR 文字。',
    );
  }
}
