import { speechSegments } from './message-text';

type Status =
  'preparing' | 'downloading' | 'generating' | 'playing' | 'blocked';
type AudioChunk = { samples: Float32Array<ArrayBuffer>; sampleRate: number };
type WorkerReply =
  | { type: 'ready' | 'initializing' | 'uncached' }
  | { type: 'download'; loaded: number; total: number }
  | ({ type: 'audio' } & AudioChunk)
  | { type: 'error'; message: string };
type Snapshot = {
  id: string;
  text: string;
  status: Status;
  part: number;
  count: number;
  loaded?: number;
  total?: number;
};
type Notice = 'empty' | 'failed' | 'downloadFailed' | 'uncached';
type Session = {
  worker: Worker;
  context: AudioContext;
  source?: AudioBufferSourceNode;
};

let session: Session | undefined;
let snapshot: Snapshot | null = null;
const listeners = new Set<() => void>();
function publish(next: Snapshot | null) {
  snapshot = next;
  for (const listener of listeners) listener();
}

export const getReadAloud = () => snapshot;
export function subscribeReadAloud(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function stopReadAloud() {
  const current = session;
  session = undefined;
  if (current) {
    current.worker.terminate();
    current.context.onstatechange = null;
    if (current.source) {
      current.source.onended = null;
      current.source.stop();
      current.source.disconnect();
    }
    void current.context.close().catch(() => {});
  }
  if (snapshot) publish(null);
}

export function resumeReadAloud() {
  void session?.context.resume().catch(() => {});
}

export function startReadAloud(
  id: string,
  markdown: string,
  notify: (notice: Notice) => void,
) {
  stopReadAloud();
  const parts = speechSegments(markdown);
  if (!parts.length) return notify('empty');

  let current: Session | undefined;
  function fail() {
    if (session !== current) return;
    const downloading = snapshot?.status === 'downloading';
    stopReadAloud();
    notify(downloading ? 'downloadFailed' : 'failed');
  }
  try {
    const worker = new Worker(
      import.meta.env.BASE_URL + 'zipvoice/a118980/worker.js',
    );
    let context: AudioContext;
    try {
      context = new AudioContext();
    } catch (error) {
      worker.terminate();
      throw error;
    }
    const playback: Session = { worker, context };
    current = playback;
    session = playback;
    // Unlock audio in the original button gesture, before any model download.
    resumeReadAloud();
    let playing = 0;
    let pending: AudioChunk | undefined;
    const publishPart = (
      status: Status,
      progress?: { loaded: number; total: number },
    ) =>
      publish({
        id,
        text: parts[playing],
        part: playing + 1,
        count: parts.length,
        status,
        ...progress,
      });
    const publishPlayback = () =>
      publishPart(context.state === 'running' ? 'playing' : 'blocked');
    const generate = (index: number) =>
      worker.postMessage({ type: 'generate', text: parts[index] });
    const play = ({ samples, sampleRate }: AudioChunk) => {
      const buffer = context.createBuffer(1, samples.length, sampleRate);
      buffer.copyToChannel(samples, 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => {
        if (session !== current) return;
        source.disconnect();
        playback.source = undefined;
        if (++playing === parts.length) return stopReadAloud();
        if (pending) {
          const next = pending;
          pending = undefined;
          try {
            play(next);
          } catch {
            fail();
          }
        } else {
          publishPart('generating');
        }
      };
      source.start();
      playback.source = source;
      publishPlayback();
      // Keep at most one upcoming segment ready while this one plays.
      if (playing + 1 < parts.length) generate(playing + 1);
    };
    context.onstatechange = () => {
      if (session === playback && playback.source) publishPlayback();
    };
    worker.onerror = fail;
    worker.onmessageerror = fail;
    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      if (session !== current) return;
      try {
        switch (data.type) {
          case 'download':
            publishPart('downloading', {
              loaded: data.loaded,
              total: data.total,
            });
            break;
          case 'uncached':
            notify('uncached');
            break;
          case 'initializing':
            publishPart('preparing');
            break;
          case 'ready':
            publishPart('generating');
            generate(0);
            break;
          case 'audio':
            if (playback.source) pending = data;
            else play(data);
            break;
          case 'error':
            console.error('ZipVoice:', data.message);
            fail();
        }
      } catch {
        fail();
      }
    };
    publishPart('preparing');
    worker.postMessage({ type: 'load' });
  } catch {
    fail();
  }
}
