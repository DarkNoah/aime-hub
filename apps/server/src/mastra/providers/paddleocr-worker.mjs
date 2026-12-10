import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { PaddleOCR } from '@paddleocr/paddleocr-js';
import cv from '@techstark/opencv-js';
import sharp from 'sharp';

// The browser SDK checks location before initializing. Passing an OpenCV Mat
// uses its documented image input without DOM decoding in this Node worker.
globalThis.location ??= new URL('http://localhost/');
const require = createRequire(import.meta.url);
const maxImageSide = 2200;
let currentModel;
let ocr;

async function pipeline(modelId) {
  if (ocr && currentModel === modelId) return ocr;
  const previous = ocr;
  ocr = undefined;
  await previous?.dispose();
  ocr = await PaddleOCR.create({
    textDetectionModelName: `${modelId}_det`,
    textRecognitionModelName: `${modelId}_rec`,
    ortOptions: { backend: 'wasm', numThreads: 1 },
    fetch: (url) => fetch(url, { signal: AbortSignal.timeout(60_000) }),
  });
  currentModel = modelId;
  return ocr;
}

async function recognize(engine, rgba) {
  const mat = cv.matFromImageData(rgba);
  try {
    const [result] = await engine.predict(mat);
    return result.items.map(({ text }) => text).join('\n');
  } finally {
    mat.delete();
  }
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
    data: bytes,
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

parentPort.on('message', async ({ modelId, data, pdf, ranges }) => {
  try {
    const engine = await pipeline(modelId);
    const markdown = pdf
      ? await readPdf(engine, data, ranges)
      : await readImage(engine, data);
    parentPort.postMessage({ markdown });
  } catch (error) {
    parentPort.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
