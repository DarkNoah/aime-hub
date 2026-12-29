import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { noopObserve } from '@mastra/core/tools';
import { LocalFilesystem, Workspace } from '@mastra/core/workspace';
import sharp from 'sharp';
import {
  localOcrModel,
  localOcrProvider,
} from '../../mastra/providers/local-ocr.js';
import type { OcrOptions } from '../../mastra/providers/ocr-model.js';
import { createExtractTool } from '../../mastra/tools/extract.js';
import { createReadFileTool } from '../../mastra/tools/read_file.js';
import {
  modelImageSize,
  prepareModelImage,
} from '../files/content/model-image.js';
import { parseFileContent } from '../files/content/parse.js';
import { inspectImageFile } from '../files/binary-file.js';
import { threadMessages } from '../threads/message-conversion.js';
import { findToolCall } from '../threads/turn-projection.js';

const model = {
  reference: 'local/Qwen/Qwen4-35B-A3B',
  modalitiesInput: ['text', 'image'],
};
const fiveMiB = 5 * 1024 * 1024;

test('vision dimensions use the common area cap and the selected model’s default detail limits', () => {
  for (const [reference, width, height, expectedWidth, expectedHeight] of [
    [model.reference, 3840, 2160, 3840, 2160],
    [model.reference, 7680, 4320, 3840, 2160],
    [model.reference, 5000, 5000, 2880, 2880],
    [model.reference, 600, 12000, 600, 12000],
    ['proxy/deepseek-flash', 600, 12000, 410, 8192],
    ['compat/openai/gpt-4o', 4000, 2000, 1536, 768],
    ['compat/gpt-5.2', 3840, 2160, 2048, 1152],
    ['compat/gpt-5.4-mini', 2048, 2048, 1600, 1600],
    ['compat/gpt-5.5', 12000, 800, 6000, 400],
    ['compat/gpt-6-astra', 500, 12000, 500, 12000],
    ['other/vision', 1, 18000, 1, 8192],
  ] as const) {
    assert.deepEqual(
      modelImageSize(width, height, reference),
      { width: expectedWidth, height: expectedHeight },
      reference,
    );
    assert.deepEqual(
      modelImageSize(height, width, reference),
      { width: expectedHeight, height: expectedWidth },
      reference,
    );
  }
});

test('the byte threshold is inclusive, small images pass through exactly and cancellation is immediate', async () => {
  const png = await sharp({
    create: { width: 32, height: 8, channels: 4, background: 'transparent' },
  })
    .png()
    .toBuffer();
  const source = inspectImageFile(png, 'tiny.png');
  const input = Buffer.alloc(fiveMiB);
  png.copy(input);
  const result = await prepareModelImage(
    input,
    source,
    model.reference,
    new AbortController().signal,
  );
  assert.equal(result.bytes, input);
  assert.equal(result.notice, undefined);
  const controller = new AbortController();
  const work = prepareModelImage(
    Buffer.concat([input, Buffer.alloc(1)]),
    source,
    model.reference,
    controller.signal,
  );
  controller.abort();
  await assert.rejects(work, { name: 'AbortError' });
});

test('oversized PNGs are compressed adaptively, and OCR still gets the exact PNG bytes and filename', async () => {
  const width = 2880,
    height = 2880;
  const data = await sharp(randomBytes(width * height * 3), {
    raw: { width, height, channels: 3 },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();
  assert.ok(data.length > 10 * 1024 * 1024);
  const input = { data, fileName: 'photo.png' };
  let calls = 0;
  const resolveOcr = async () => ({
    model: {
      provider: 'remote',
      modelId: 'ocr',
      doOCR: async ({ input: original }: OcrOptions) => {
        calls++;
        assert.equal(original.fileName, input.fileName);
        assert.ok(original.data && data.equals(original.data));
        return { markdown: 'original text', taskId: 'ocr' };
      },
    },
  });
  const result = await parseFileContent(input, { model }, { resolveOcr });
  assert.equal(result.text, 'original text');
  assert.equal(result.images?.length, 1);
  const media = result.images![0];
  const bytes = Buffer.from(media.data, 'base64');
  assert.ok(bytes.length <= fiveMiB);
  assert.equal(result.size, bytes.length);
  assert.equal(media.mimeType, 'image/jpeg');
  assert.equal(media.fileName, 'photo.jpg');
  assert.equal((await sharp(bytes).metadata()).format, 'jpeg');
  assert.equal(result.width, width);
  assert.equal(result.height, height);
  assert.match(result.imageNotice!, /图片已压缩/);
  assert.doesNotMatch(result.imageNotice!, /缩放/);
  const plain = await parseFileContent(
    input,
    { model, parameters: { image_base64: false } },
    { resolveOcr },
  );
  assert.equal(plain.images, undefined);
  assert.equal(plain.size, data.length);
  assert.equal(plain.imageNotice, undefined);
  assert.equal(calls, 2);
});

test('all six built-in OCR models keep their own 2200px preprocessing and 64MP input guard', async () => {
  for (const { id } of localOcrProvider.models) {
    const local = localOcrModel('local-paddleocr/' + id)!;
    assert.deepEqual(local.imageLimits, {
      maxInputPixels: 64_000_000,
      maxImageSide: 2200,
    });
  }
  const ocr = localOcrModel('local-paddleocr/PP-OCRv6-structure_medium')!;
  const data = await sharp({
    create: { width: 3000, height: 200, channels: 3, background: 'white' },
  })
    .png()
    .toBuffer();
  const input = { data, fileName: 'scan.png' };
  const doOCR = test.mock.fn(async () => ({
    markdown: 'text',
    taskId: 'test',
  }));
  const dependencies = {
    resolveOcr: async () => ({ model: { ...ocr, doOCR } }),
  };
  const result = await parseFileContent(input, { model }, dependencies);
  assert.equal(result.width, 3000);
  assert.match(result.imageNotice!, /OCR.*2200/);
  assert.ok(data.equals(Buffer.from(result.images![0].data, 'base64')));
  // Only the header is inspected here. Never allocate a 64MP test bitmap.
  const header = Buffer.from(data);
  header.writeUInt32BE(8000, 16);
  header.writeUInt32BE(8000, 20);
  const oversized = { ...input, data: header };
  await parseFileContent(oversized, {}, dependencies);
  assert.equal(doOCR.mock.callCount(), 2);
  header.writeUInt32BE(8001, 16);
  await assert.rejects(parseFileContent(oversized, {}, dependencies), {
    code: 'OCR_IMAGE_TOO_LARGE',
  });
  const skipped = await parseFileContent(
    oversized,
    { skipOcrErrors: true },
    dependencies,
  );
  assert.match(skipped.warnings!.join(''), /6400 万像素.*跳过 OCR/);
  assert.equal(doOCR.mock.callCount(), 2);
});

test('both tools preserve the entire image, expose resize notices and keep extract JSON clean in chat history', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'model-image-'));
  const workspace = new Workspace({
    filesystem: new LocalFilesystem({ basePath: directory }),
  });
  await workspace.init();
  t.after(async () => {
    await workspace.destroy();
    await rm(directory, { recursive: true, force: true });
  });
  const data = await sharp(
    Buffer.from(
      '<svg width="400" height="10000"><rect width="400" height="40" fill="red"/><rect y="9960" width="400" height="40" fill="blue"/></svg>',
    ),
  )
    .png()
    .toBuffer();
  const path = 'long.png';
  await writeFile(join(directory, path), data);
  const vision = { ...model, reference: 'proxy/deepseek-flash' };
  const tool = createReadFileTool(undefined, {
    resolveCurrentModel: async () => vision,
  });
  const result = await tool.execute!(
    { path, showLineNumbers: false },
    { workspace, observe: noopObserve },
  );
  assert.ok(
    result && typeof result === 'object' && 'ok' in result && result.ok,
  );
  assert.equal(result.content.length, 2);
  assert.deepEqual([result.width, result.height], [328, 8192]);
  const notice = result.warnings![0];
  assert.match(notice, /等比缩放.*400 × 10000.*328 × 8192.*未裁剪/);
  assert.ok(JSON.stringify(await tool.toModelOutput!(result)).includes(notice));
  const bytes = Buffer.from(result.content[1].data, 'base64');
  const pixels = await sharp(bytes).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...pixels.subarray(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...pixels.subarray(-4)], [0, 0, 255, 255]);
  assert.equal(pixels[Math.floor(pixels.length / 2) + 3], 0);

  const fields = JSON.stringify({
    type: 'object',
    properties: { n: { type: 'number' } },
    required: ['n'],
  });
  const mock = new MastraLanguageModelV2Mock({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({
            type: 'tool-call',
            toolCallId: 'resize',
            toolName: 'extract',
            input: JSON.stringify({ source: path, fields }),
          });
          controller.enqueue({
            type: 'finish',
            finishReason: 'tool-calls',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          });
          controller.close();
        },
      }),
    }),
  });
  const extract = createExtractTool(undefined, {
    resolveModel: async () => ({ ...vision, model: mock }),
    generate: async ({ messages }) => {
      assert.ok(JSON.stringify(messages).includes(notice));
      assert.ok(JSON.stringify(messages).includes(bytes.toString('base64')));
      return { n: 7 };
    },
  });
  const agent = new Agent({
    id: 'resize-test',
    name: 'Resize test',
    instructions: 'Extract.',
    model: mock,
    tools: { extract },
    workspace,
  });
  const response = await agent.stream('Extract.', { maxSteps: 1 });
  await response.consumeStream();
  const messages = threadMessages((await response.response).dbMessages!);
  const detail = findToolCall(messages, 'resize');
  assert.equal(detail?.toolMetadata?.imageNotice, notice);
  assert.deepEqual(JSON.parse(String(detail?.output)), { n: 7 });
  assert.ok(data.equals(await readFile(join(directory, path))));
});
