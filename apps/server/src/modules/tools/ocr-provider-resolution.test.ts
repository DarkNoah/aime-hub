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
  localOcrProvider,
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

test('read_file accepts all local OCR tiers without a provider record and defaults to tiny', async () => {
  const f = fixture('newapi');
  assert.equal(defaultLocalOcrReference, 'local-paddleocr/PP-OCRv6_tiny');
  const ids = [
    'PP-OCRv6_tiny',
    'PP-OCRv6_small',
    'PP-OCRv6_medium',
    'PP-OCRv6-structure_tiny',
    'PP-OCRv6-structure_small',
    'PP-OCRv6-structure_medium',
  ];
  assert.deepEqual(
    localOcrProvider.models.map(({ id }) => id),
    ids,
  );
  for (const id of ids) {
    const model = `local-paddleocr/${id}`;
    await f.service.update('read_file', { ...defaultReadFileConfig, model });
    assert.deepEqual(f.saved(), {
      id: 'tool:read_file',
      value: { ...defaultReadFileConfig, model },
    });
  }
});

async function salesReport() {
  const rows = [
    ['Name', 'Quantity', 'Price'],
    ['Apple', '12', '1500'],
    ['Orange', '36', '4500'],
    ['Cherry', '20', '5000'],
  ];
  const cells = rows.flatMap((row, y) =>
    row.map(
      (value, x) =>
        `<text x="${38 + x * 300}" y="${53 + y * 80}">${value}</text>`,
    ),
  );
  const image = await sharp(
    Buffer.from(`
    <svg width="1080" height="1180" xmlns="http://www.w3.org/2000/svg">
      <rect width="100%" height="100%" fill="white"/>
      <g font-family="sans-serif" font-size="32">
        <text x="340" y="154" font-size="56" font-weight="bold">Invoice 12345</text>
        <text x="90" y="270">This report shows the sales totals for last week.</text>
        <g transform="translate(90,400)">
          <g stroke="black" stroke-width="2">
            <rect width="900" height="320" fill="white"/>
            <path d="M0 80H900M0 160H900M0 240H900M300 0V320M600 0V320"/>
          </g>
          ${cells.join('')}
        </g>
        <text x="90" y="900">The total is 11000 for three different products.</text>
      </g>
    </svg>
  `),
  )
    .png()
    .toBuffer();
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('IGNORE OTHER PAGE');
  const page = pdf.addPage([540, 590]);
  page.drawImage(await pdf.embedPng(image), {
    x: 0,
    y: 0,
    width: 540,
    height: 590,
  });
  // A partial text layer must not bypass explicit structure recognition.
  page.drawText('Order 12345', { x: 45, y: 90, size: 16 });
  const table = rows
    .map((row) => `<tr><td>${row.join('</td><td>')}</td></tr>`)
    .join('');
  return { image, pdf: await pdf.save(), table: `<table>${table}</table>` };
}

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
    async function extractSecondPage(source: string) {
      const result = await extract.execute!(
        {
          source,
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
      const message = languageModel.doGenerateCalls
        .at(-1)
        ?.prompt.find(({ role }) => role === 'user');
      assert.ok(message?.role === 'user');
      return message.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n');
    }
    const prompt = await extractSecondPage('invoice.pdf');
    assert.match(prompt, /Invoice\s*12345/i);
    assert.match(prompt, /Page 2/);
    assert.doesNotMatch(prompt, /IGNORE OTHER PAGE/);

    const report = await salesReport();
    await writeFile(join(directory, 'report.png'), report.image);
    await writeFile(join(directory, 'report.pdf'), report.pdf);
    async function readReport(modelId: string) {
      selected = `local-paddleocr/${modelId}`;
      const configured = (await service.buildTools(['read_file']))
        .read_file as typeof read;
      const result = await configured.execute!({ path: 'report.png' }, context);
      assert.ok(
        result && typeof result === 'object' && 'ok' in result && result.ok,
      );
      assert.equal(result.model, selected);
      return result.content[0].text;
    }
    const text = await readReport('PP-OCRv6_medium');
    assert.match(text, /Invoice\s*12345/i);
    assert.doesNotMatch(text, /<table>/);
    for (const tier of ['tiny', 'small', 'medium']) {
      const structured = await readReport(`PP-OCRv6-structure_${tier}`);
      assert.match(structured, /#+ Invoice\s*12345\s+This report/i);
      assert.ok(structured.includes(report.table), structured);
      const markdown = await extractSecondPage('report.pdf');
      assert.match(markdown, /## Page 2\s+#+ Invoice\s*12345\s+This report/i);
      assert.ok(markdown.includes(report.table), markdown);
      assert.match(
        markdown,
        /<\/table>\s+The total is 11000[\s\S]*Order\s*12345/i,
      );
      assert.doesNotMatch(markdown, /IGNORE OTHER PAGE/);
    }
    assert.equal(await readReport('PP-OCRv6_medium'), text);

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
