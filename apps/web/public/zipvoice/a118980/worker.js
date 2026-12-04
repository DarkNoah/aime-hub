// Classic worker for the unmodified Emscripten scripts from the same release.
const assetBase =
  'https://huggingface.co/spaces/k2-fsa/web-assembly-zh-en-tts-zipvoice/resolve/a118980aaa8d985d10e57425c1fdc2301c05f4cc/';
const assets = [
  { name: 'sherpa-onnx-wasm-main-tts.wasm', size: 13473435 },
  { name: 'sherpa-onnx-wasm-main-tts.data', size: 204108836 },
];
const total = assets.reduce((sum, file) => sum + file.size, 0);
let tts;
let referenceAudio;

function openCache() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('zipvoice-models', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function cachedFile(db, key) {
  return new Promise((resolve, reject) => {
    const request = db.transaction('files').objectStore('files').get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function saveFile(db, key, bytes) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('files', 'readwrite');
    transaction.objectStore('files').put(new Blob([bytes]), key);
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

async function loadAssets() {
  const db = await openCache().catch(() => undefined);
  const buffers = [];
  let completed = 0;
  let cacheWarning = false;
  try {
    for (const { name, size } of assets) {
      const url = assetBase + name;
      const cached = db && (await cachedFile(db, url).catch(() => undefined));
      if (cached?.size === size) {
        buffers.push(await cached.arrayBuffer());
        completed += size;
        continue;
      }
      const progress = (loaded) =>
        self.postMessage({
          type: 'download',
          loaded: completed + loaded,
          total,
        });
      progress(0);
      const response = await fetch(url, { credentials: 'omit' });
      if (!response.ok || !response.body)
        throw new Error('Download failed: ' + name);
      const reader = response.body.getReader();
      const bytes = new Uint8Array(size);
      let offset = 0;
      let lastReport = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes.set(value, offset);
        offset += value.length;
        if (performance.now() - lastReport > 100) {
          progress(offset);
          lastReport = performance.now();
        }
      }
      if (offset !== size) throw new Error('Incomplete file: ' + name);
      progress(size);
      if (
        !db ||
        !(await saveFile(db, url, bytes).then(
          () => true,
          () => false,
        ))
      ) {
        cacheWarning = true;
      }
      completed += size;
      buffers.push(bytes.buffer);
    }
    if (cacheWarning) self.postMessage({ type: 'uncached' });
    return buffers;
  } finally {
    db?.close();
  }
}

async function initialize() {
  const [wasm, data] = await loadAssets();
  self.postMessage({ type: 'initializing' });
  const response = await fetch('reference.pcm');
  if (!response.ok) throw new Error('Could not load the reference voice');
  const pcm = new Int16Array(await response.arrayBuffer());
  referenceAudio = Float32Array.from(pcm, (sample) => sample / 32768);

  await new Promise((resolve, reject) => {
    self.Module = {
      wasmBinary: wasm,
      getPreloadedPackage: () => data,
      onAbort: reject,
      onRuntimeInitialized: resolve,
    };
    self.importScripts(
      'vendor/sherpa-onnx-tts.js',
      'vendor/sherpa-onnx-wasm-main-tts.js',
    );
  });
  tts = self.createOfflineTts(self.Module);
  if (!tts.handle) throw new Error('Could not initialize ZipVoice');
  delete self.Module.getPreloadedPackage;
  delete self.Module.wasmBinary;
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'load') {
      await initialize();
      self.postMessage({ type: 'ready' });
    } else if (data.type === 'generate') {
      const { samples, sampleRate } = tts.generateWithConfig(data.text, {
        speed: 1,
        numSteps: 4,
        referenceAudio,
        referenceSampleRate: 24000,
        referenceText:
          '我最近在学习machine learning，希望能够在未来的artificial intelligence领域有所建树。',
        extra: { min_char_in_sentence: 10 },
      });
      if (!samples.length || !sampleRate) throw new Error('Empty audio');
      self.postMessage({ type: 'audio', samples, sampleRate }, [
        samples.buffer,
      ]);
    }
  } catch (error) {
    self.postMessage({ type: 'error', message: String(error) });
  }
};
