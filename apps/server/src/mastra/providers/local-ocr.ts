import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { modelReference, type AvailableProvider } from '@aime/shared/providers';
import { withAbortSignal } from '../../lib/abort.js';
import { pageSelection } from '../../modules/files/content/selection.js';
import type { OcrModel } from './ocr-model.js';

const providerId = 'local-paddleocr';
const modelIds = ['PP-OCRv6_tiny', 'PP-OCRv6_small'] as const;
type LocalOcrModelId = (typeof modelIds)[number];

export const defaultLocalOcrReference = modelReference(providerId, modelIds[0]);
export const localOcrProvider: AvailableProvider = {
  id: providerId,
  name: 'PaddleOCR (Server CPU)',
  type: 'paddleocr',
  enabled: true,
  models: modelIds.map((id) => ({
    providerId,
    id,
    modelType: 'ocr',
    name: id,
    displayName: null,
    description: null,
    enabled: true,
    modalitiesInput: ['pdf', 'image'],
    modalitiesOutput: ['text'],
    reasoning: false,
    toolCall: false,
    limitContext: null,
    limitOutput: null,
  })),
};

export function isLocalOcrReference(reference: string) {
  return modelIds.some((id) => modelReference(providerId, id) === reference);
}

type Job = {
  modelId: LocalOcrModelId;
  data: Uint8Array;
  pdf: boolean;
  ranges?: number[][];
};
type Reply = { markdown: string } | { error: string };

let worker: ChildProcess | undefined;
let previousJob = Promise.resolve();

function startWorker() {
  // Isolate the native ONNX addon so aborting a session cannot terminate the server.
  const instance = fork(
    new URL('./paddleocr-worker.mjs', import.meta.url),
    [],
    {
      execArgv: [],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    },
  );
  worker = instance;
  instance.on('error', () => {
    if (worker === instance) worker = undefined;
  });
  instance.once('exit', () => {
    if (worker === instance) worker = undefined;
  });
  return instance;
}

async function runJob(job: Job, signal: AbortSignal) {
  signal.throwIfAborted();
  const instance = worker?.connected ? worker : startWorker();
  instance.ref();
  instance.channel?.ref();
  const stop = () => {
    if (worker === instance) worker = undefined;
    instance.kill('SIGKILL');
  };
  signal.addEventListener('abort', stop, { once: true });
  let receive: ((reply: Reply) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;
  let exit: (() => void) | undefined;
  try {
    return await withAbortSignal(
      signal,
      () =>
        new Promise<string>((resolve, reject) => {
          receive = (reply) => {
            if ('error' in reply) reject(new Error(reply.error));
            else resolve(reply.markdown);
          };
          fail = reject;
          exit = () =>
            reject(new Error('PaddleOCR worker exited unexpectedly'));
          instance.once('message', receive);
          instance.once('error', fail);
          instance.once('exit', exit);
          instance.once('disconnect', exit);
          instance.send(job, (error) => {
            if (error) reject(error);
          });
        }),
    );
  } finally {
    signal.removeEventListener('abort', stop);
    if (receive) instance.off('message', receive);
    if (fail) instance.off('error', fail);
    if (exit) {
      instance.off('exit', exit);
      instance.off('disconnect', exit);
    }
    instance.channel?.unref();
    instance.unref();
  }
}

export function localOcrModel(reference: string): OcrModel | undefined {
  const modelId = modelIds.find(
    (id) => modelReference(providerId, id) === reference,
  );
  if (!modelId) return undefined;
  return {
    provider: providerId,
    modelId,
    local: true,
    supportsPageRanges: true,
    async doOCR({ input, abortSignal, pageRanges }) {
      if (!input.data) throw new Error('Local OCR requires file bytes');
      const timeout = AbortSignal.timeout(600_000);
      const signal = abortSignal
        ? AbortSignal.any([abortSignal, timeout])
        : timeout;
      const selection = pageSelection(pageRanges, 'pdf_pages');
      const run = previousJob.then(() => {
        signal.throwIfAborted();
        return runJob(
          {
            modelId,
            data: input.data,
            pdf: extname(input.fileName).toLowerCase() === '.pdf',
            ranges: selection
              ?.split(',')
              .map((range) => range.split('-').map(Number)),
          },
          signal,
        );
      });
      previousJob = run.then(
        () => {},
        () => {},
      );
      const markdown = await withAbortSignal(signal, () => run);
      return { markdown, taskId: randomUUID() };
    },
  };
}
