import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { Workspace, LocalFilesystem } from '@mastra/core/workspace';
import { noopObserve } from '@mastra/core/tools';
import {
  defaultExtractConfig,
  defaultReadFileConfig,
} from '@aime/shared/tools';
import { emptyModelDefaults } from '@aime/shared/providers';
import { ToolService } from './service.js';
import { XinferenceProvider } from '../../mastra/providers/xinference.js';
import type { createReadFileTool } from '../../mastra/tools/read_file.js';
import type { createExtractTool } from '../../mastra/tools/extract.js';
import {
  defaultLocalOcrReference,
  localOcrModel,
} from '../../mastra/providers/local-ocr.js';
import { pdfFixture } from './file-content-fixtures.js';

function fixture(type = 'xinference', enabled = true, modelType = 'ocr') {
  const reference = 'ocr/MiniCPM-OCR-1.0';
  let calls = 0;
  let saved: unknown;
  const provider = new XinferenceProvider(
    { id: 'ocr', baseUrl: 'https://ocr.example' },
    async (url, options) => {
      assert.equal(url, 'https://ocr.example/v1/documents/parse');
      const form = await new Response(new Uint8Array(options.body as Buffer), {
        headers: options.headers,
      }).formData();
      assert.equal(form.get('response_format'), 'md');
      calls++;
      return {
        url,
        status: 200,
        headers: { 'content-type': 'text/markdown' },
        body: Buffer.from(
          '# OCR invoice\n\n<table><tr><td>665.50</td></tr></table>',
        ),
      };
    },
  );
  const providers = {
    getDefaults: async () => ({ ...emptyModelDefaults, ocrModel: reference }),
    getModel: async () => ({
      id: 'MiniCPM-OCR-1.0',
      providerId: 'ocr',
      enabled,
      modelType,
      modalitiesOutput: ['text'],
    }),
    getProviderInstance: async () => ({
      type,
      ocrModel: provider.ocrModel.bind(provider),
    }),
  } as unknown as ConstructorParameters<typeof ToolService>[1];
  const database = {
    getRepository: () => ({
      findOneBy: async () => ({ value: defaultReadFileConfig }),
      upsert: async (value: unknown) => {
        saved = value;
      },
    }),
  } as unknown as DataSource;
  return {
    service: new ToolService(database, providers),
    reference,
    calls: () => calls,
    saved: () => saved,
  };
}

test('ToolService default Xinference OCR reaches multipart Markdown parsing through read_file', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ocr-resolution-'));
  const workspace = new Workspace({
    filesystem: new LocalFilesystem({ basePath: directory }),
  });
  await workspace.init();
  t.after(async () => {
    await workspace.destroy();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(join(directory, 'invoice.pdf'), pdfFixture());
  const f = fixture();
  const tools = await f.service.buildTools(['read_file']);
  const tool = tools.read_file as ReturnType<typeof createReadFileTool>;
  const result = await tool.execute!(
    { path: 'invoice.pdf', encoding: 'utf-8', showLineNumbers: false },
    { workspace, observe: noopObserve },
  );
  assert.ok(result && typeof result === 'object' && 'ok' in result);
  assert.equal(result.ok, true);
  assert.equal(result.model, f.reference);
  assert.equal(result.warnings, undefined);
  assert.match(result.content[0].text, /<table>/);
  assert.equal(f.calls(), 1);
});

test('explicit Xinference OCR config is accepted; unsupported providers and invalid models remain rejected', async () => {
  const f = fixture();
  await f.service.update('read_file', {
    ...defaultReadFileConfig,
    model: f.reference,
  });
  assert.ok(f.saved());
  for (const invalid of [
    fixture('newapi'),
    fixture('xinference', false),
    fixture('xinference', true, 'language'),
  ]) {
    await assert.rejects(
      invalid.service.update('read_file', {
        ...defaultReadFileConfig,
        model: invalid.reference,
      }),
      { code: 'INVALID_OCR_MODEL' },
    );
    assert.equal(invalid.saved(), undefined);
  }
});

test('read_file accepts both local OCR models without a provider record', async () => {
  const f = fixture('newapi');
  for (const tier of ['tiny', 'small']) {
    const model = `local-paddleocr/PP-OCRv6_${tier}`;
    await f.service.update('read_file', { ...defaultReadFileConfig, model });
    assert.deepEqual(f.saved(), {
      id: 'tool:read_file',
      value: { ...defaultReadFileConfig, model },
    });
  }
});

test(
  'native OCR serves both tools and recovers queued work after a child crash',
  {
    skip: process.env.PADDLEOCR_INTEGRATION !== '1',
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'native-ocr-'));
    const workspace = new Workspace({
      filesystem: new LocalFilesystem({ basePath: directory }),
    });
    await workspace.init();
    t.after(async () => {
      await workspace.destroy();
      await rm(directory, { recursive: true, force: true });
    });
    const png = await sharp(
      Buffer.from(
        '<svg width="650" height="180"><rect width="100%" height="100%" fill="white"/><text x="32" y="96" font-family="sans-serif" font-size="44">Invoice 12345</text></svg>',
      ),
    )
      .png()
      .toBuffer();
    await writeFile(join(directory, 'invoice.png'), png);
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('IGNORE OTHER PAGE');
    pdf.addPage([650, 180]).drawImage(await pdf.embedPng(png), {
      x: 0,
      y: 0,
      width: 650,
      height: 180,
    });
    await writeFile(join(directory, 'invoice.pdf'), await pdf.save());

    const languageModel = new MastraLanguageModelV2Mock({
      doGenerate: async () => ({
        content: [{ type: 'text', text: '{"invoice":"12345"}' }],
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        warnings: [],
      }),
    });
    let selected: string | null = null;
    const database = {
      getRepository: () => ({
        findOneBy: async ({ id }: { id: string }) => ({
          value:
            id === 'tool:read_file'
              ? { ...defaultReadFileConfig, model: selected }
              : { ...defaultExtractConfig, mode: 'fast' },
        }),
      }),
    } as unknown as DataSource;
    const providers = {
      getDefaults: async () => ({
        ...emptyModelDefaults,
        defaultModel: 'mock/text',
      }),
      getModel: async () => ({
        id: 'text',
        providerId: 'mock',
        enabled: true,
        modelType: 'language',
        modalitiesInput: ['text'],
        modalitiesOutput: ['text'],
      }),
      getProviderInstance: async () => ({ languageModel: () => languageModel }),
    } as unknown as ConstructorParameters<typeof ToolService>[1];

    const children: ChildProcess[] = [];
    const starts = channel('child_process');
    const capture = (event: unknown) => {
      const child = (event as { process: ChildProcess }).process;
      child.once('spawn', () => {
        if (child.spawnargs.some((arg) => arg.endsWith('paddleocr-worker.mjs')))
          children.push(child);
      });
    };
    starts.subscribe(capture);
    t.after(() => {
      starts.unsubscribe(capture);
    });

    const service = new ToolService(database, providers);
    const tools = await service.buildTools(['read_file', 'extract']);
    const context = { workspace, observe: noopObserve };
    const read = tools.read_file as ReturnType<typeof createReadFileTool>;
    const file = await read.execute!(
      { path: 'invoice.png', showLineNumbers: false },
      context,
    );
    assert.ok(file && typeof file === 'object' && 'ok' in file && file.ok);
    assert.equal(file.model, defaultLocalOcrReference);
    assert.match(file.content[0].text, /Invoice\s*12345/i);
    selected = 'local-paddleocr/PP-OCRv6_small';
    const extract = tools.extract as ReturnType<typeof createExtractTool>;
    const result = await extract.execute!(
      {
        source: 'invoice.pdf',
        parameters: { pdf_pages: '2' },
        fields: JSON.stringify({
          type: 'object',
          properties: { invoice: { type: 'string' } },
          required: ['invoice'],
        }),
      },
      context,
    );
    assert.deepEqual(JSON.parse(String(result)), { invoice: '12345' });
    const message = languageModel.doGenerateCalls[0]?.prompt.find(
      ({ role }) => role === 'user',
    );
    assert.ok(message?.role === 'user');
    const prompt = message.content
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('\n');
    assert.match(prompt, /Invoice\s*12345/i);
    assert.match(prompt, /Page 2/);
    assert.doesNotMatch(prompt, /IGNORE OTHER PAGE/);

    assert.equal(children.length, 1);
    const model = localOcrModel(defaultLocalOcrReference)!;
    const job = { input: { data: png, fileName: 'invoice.png' } };
    const interrupted = assert.rejects(model.doOCR(job), /exited unexpectedly/);
    const queued = model.doOCR(job);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(children[0]!.kill('SIGKILL'));
    await interrupted;
    assert.match((await queued).markdown, /Invoice\s*12345/i);
    assert.equal(children.length, 2);
    assert.notEqual(children[0]!.pid, children[1]!.pid);
  },
);
