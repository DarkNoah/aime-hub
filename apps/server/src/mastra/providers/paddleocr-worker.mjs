import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';
import { PaddleOcrService, PaddleStructureService } from 'paddleocr';
import sharp from 'sharp';
import { loadModel, loadOcrModels } from './paddleocr-models.mjs';

const require = createRequire(import.meta.url);
const ort = {
  Tensor,
  InferenceSession: {
    create: (bytes) =>
      InferenceSession.create(bytes, {
        executionProviders: ['cpu'],
        intraOpNumThreads: Math.min(4, availableParallelism()),
      }),
  },
};

async function createService(modelId, structureBase) {
  const modelPreset = structureBase ?? modelId;
  const ocr = { ort, modelPreset, ...(await loadOcrModels(modelPreset)) };
  if (!structureBase) return PaddleOcrService.createInstance(ocr);
  return PaddleStructureService.createInstance({
    ort,
    ocr,
    // SLANet_plus uses the SLANet vocabulary and the padded coordinates expected by the SDK.
    tableStructure: {
      preset: 'SLANet',
      ...(await loadModel('SLANet_plus')),
    },
    options: { markdown: { enabled: false } },
    layout: {
      preset: 'PP-DocLayout_plus-L',
      ...(await loadModel('PP-DocLayout_plus-L')),
      layoutNms: true,
    },
  });
}

// Each factory owns its ONNX sessions. Keep only one pipeline resident.
let current;
async function pipeline(modelId, structureBase) {
  if (current?.modelId === modelId) return current;
  const previous = current;
  current = undefined;
  await previous?.service.destroy();
  current = { modelId, service: await createService(modelId, structureBase) };
  return current;
}

function tableHtml(table) {
  const matched = table?.matched;
  return matched?.cellTexts.some((text) => text.trim())
    ? `<table>${matched.html}</table>`
    : '';
}

function documentMarkdown({ regions, stages, image }) {
  // The SDK can assign the same line to overlapping title/text regions, and
  // its Markdown skips unclassified lines. Place each page OCR line once.
  const blocks = regions.map(({ type, bbox, table }) => ({
    type,
    bbox,
    html: tableHtml(table),
    lines: [],
  }));
  const tables = blocks.filter((block) => block.html);
  const headings = blocks.filter(
    ({ type }) => type === 'doc_title' || type === 'paragraph_title',
  );
  const candidates = [...tables, ...headings, ...blocks];
  for (const { text, box } of stages.ocr.result ?? []) {
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const block = candidates.find(
      ({ bbox: [left, top, right, bottom] }) =>
        x >= left && x <= right && y >= top && y <= bottom,
    );
    if (block) block.lines.push(text);
    else blocks.push({ type: 'text', bbox: [box.x, box.y], lines: [text] });
  }

  // Keep the SDK's column order for multi-column pages. A centered heading
  // on a single-column page can otherwise be mistaken for a right column.
  const center = image.width / 2;
  if (
    !regions.some(({ bbox }) => bbox[2] < center) ||
    !regions.some(({ bbox }) => bbox[0] > center)
  )
    blocks.sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);
  return blocks
    .map(({ html, type, lines }) => {
      if (html) return html;
      if (!lines.length) return '';
      if (type === 'doc_title') return `# ${lines.join(' ')}`;
      if (type === 'paragraph_title') return `## ${lines.join(' ')}`;
      return lines.join('\n');
    })
    .filter(Boolean)
    .join('\n\n');
}

async function recognize({ service }, rgba) {
  const data = new Uint8Array(
    rgba.data.buffer,
    rgba.data.byteOffset,
    rgba.data.byteLength,
  );
  const image = { width: rgba.width, height: rgba.height, data };
  if (service instanceof PaddleStructureService)
    return documentMarkdown(await service.run(image));
  const lines = await service.recognize(image);
  return lines.map(({ text }) => text).join('\n');
}

async function readImage(engine, bytes, { maxInputPixels, maxImageSide }) {
  const { data, info } = await sharp(bytes, {
    limitInputPixels: maxInputPixels,
  })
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

async function readPdf(engine, bytes, ranges, { maxImageSide }) {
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
process.on(
  'message',
  async ({ modelId, structureBase, data, pdf, ranges, imageLimits }) => {
    try {
      const engine = await pipeline(modelId, structureBase);
      const markdown = pdf
        ? await readPdf(engine, data, ranges, imageLimits)
        : await readImage(engine, data, imageLimits);
      process.send({ markdown });
    } catch (error) {
      process.send({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
);
