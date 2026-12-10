import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';
import { PaddleOcrService } from 'paddleocr';
import sharp from 'sharp';
import { loadOcrModels } from './paddleocr-models.mjs';

const require = createRequire(import.meta.url);
const maxImageSide = 2200;
let currentModel;
let ocr;

async function pipeline(modelId) {
  if (ocr && currentModel === modelId) return ocr;
  const previous = ocr;
  ocr = undefined;
  await previous?.destroy();
  ocr = await PaddleOcrService.createInstance({
    modelPreset: modelId,
    ...(await loadOcrModels(modelId)),
    ort: {
      Tensor,
      InferenceSession: {
        create: (bytes) =>
          InferenceSession.create(bytes, {
            executionProviders: ['cpu'],
            intraOpNumThreads: Math.min(4, availableParallelism()),
          }),
      },
    },
  });
  currentModel = modelId;
  return ocr;
}

async function recognize(engine, rgba) {
  const data = new Uint8Array(
    rgba.data.buffer,
    rgba.data.byteOffset,
    rgba.data.byteLength,
  );
  const lines = await engine.recognize({
    width: rgba.width,
    height: rgba.height,
    data,
  });
  return lines.map(({ text }) => text).join('\n');
}

async function readImage(engine, bytes) {
  const { data, info } = await sharp(bytes, { limitInputPixels: 64_000_000 })
    .rotate()
    .resize(maxImageSide, maxImageSide, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .flatten({ background: 'white' })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return recognize(engine, { data, width: info.width, height: info.height });
}

async function readPdf(engine, bytes, ranges) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const directory = dirname(require.resolve('pdfjs-dist/package.json'));
  const task = getDocument({
    // Node IPC preserves Buffers, while PDF.js requires a plain Uint8Array.
    data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    cMapUrl: join(directory, 'cmaps') + sep,
    cMapPacked: true,
    standardFontDataUrl: join(directory, 'standard_fonts') + sep,
    stopAtErrors: true,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages > 5000 || (ranges && ranges.at(-1).at(-1) > doc.numPages))
      throw new Error('PDF page selection is out of range');
    const pages = [];
    for (let index = 1; index <= doc.numPages; index++) {
      if (
        ranges &&
        !ranges.some(([first, last = first]) => index >= first && index <= last)
      )
        continue;
      const page = await doc.getPage(index);
      const { width, height } = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({
        scale: Math.min(3, maxImageSide / Math.max(width, height)),
      });
      const canvas = doc.canvasFactory.create(
        Math.max(1, Math.ceil(viewport.width)),
        Math.max(1, Math.ceil(viewport.height)),
      );
      try {
        await page.render({ canvasContext: canvas.context, viewport }).promise;
        const rgba = canvas.context.getImageData(
          0,
          0,
          canvas.canvas.width,
          canvas.canvas.height,
        );
        const text = await recognize(engine, rgba);
        if (text.trim()) pages.push(`## Page ${index}\n\n${text}`);
      } finally {
        doc.canvasFactory.destroy(canvas);
        page.cleanup();
      }
    }
    return pages.join('\n\n');
  } finally {
    await task.destroy();
  }
}

process.once('disconnect', () => process.exit(0));
process.on('message', async ({ modelId, data, pdf, ranges }) => {
  try {
    const engine = await pipeline(modelId);
    const markdown = pdf
      ? await readPdf(engine, data, ranges)
      : await readImage(engine, data);
    process.send({ markdown });
  } catch (error) {
    process.send({
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
