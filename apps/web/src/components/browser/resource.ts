import {
  emptyBrowserState,
  BrowserInputQueue,
  isBrowserInput,
  type BrowserAction,
  type BrowserFrame,
  type BrowserState,
} from '@aime/shared/browser';
import { connectBrowserVideo, type BrowserVideo } from './video';
import { api, apiErrorCode } from '@/lib/rpc';
import { SharedEventSource } from '@/components/realtime/event-source';

export type BrowserViewState = BrowserState & {
  connection: 'connecting' | 'connected' | 'disconnected' | 'forbidden';
};

/** Share one feed and peer. A dock alone only requests JPEG. */
export function createBrowserResource(threadId: string, sessionId: string) {
  let state: BrowserViewState = {
    ...emptyBrowserState,
    connection: 'connecting',
  };
  const listeners = new Set<() => void>();
  const frames = new Set<(frame: BrowserFrame | null) => void>();
  let lastFrame: BrowserFrame | null = null;
  let source: SharedEventSource | undefined;
  let controller: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;
  let peer: ReturnType<typeof connectBrowserVideo> | undefined;
  let video: BrowserVideo | null = null;
  let feedId: string | undefined;
  let attempted = false;
  const screens = new Map<
    (video: BrowserVideo | null) => void,
    { preferred: boolean; onError: (error: unknown) => void }
  >();
  const input = new BrowserInputQueue(async (action, signal) => {
    if (isBrowserInput(action) && peer?.send(action)) return;
    await api.threads.browser.action(
      { params: { threadId }, body: action },
      { signal },
    );
  });

  function display(current: BrowserVideo | null) {
    video = current;
    for (const listener of screens.keys()) listener(current);
  }

  function stopVideo(notify = true) {
    const previous = peer;
    peer = undefined;
    previous?.close(notify);
    if (video) display(null);
  }

  function syncVideo() {
    if (
      state.status !== 'ready' ||
      state.connection !== 'connected' ||
      ![...screens.values()].some((s) => s.preferred)
    ) {
      stopVideo();
      attempted = false;
      return;
    }
    if (!feedId || attempted || typeof RTCPeerConnection === 'undefined')
      return;
    attempted = true;
    const current = connectBrowserVideo(
      threadId,
      feedId,
      (next) => {
        if (peer === current) display(next);
      },
      () => {
        if (peer === current) stopVideo();
      },
    );
    peer = current;
  }

  function update(next: BrowserViewState) {
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    if (state.connection !== 'connected') feedId = undefined;
    syncVideo();
    if (state.status !== 'ready' || state.connection !== 'connected') {
      lastFrame = null;
      for (const listener of frames) listener(null);
    }
    for (const listener of listeners) listener();
  }
  function connect() {
    if (!sessionId) return;
    controller = new AbortController();
    const signal = controller.signal;
    update({ ...state, connection: 'connecting' });
    void api.threads.browser
      .state({ params: { threadId } }, { signal })
      .then((initial) => {
        if (signal.aborted) return;
        update({ ...initial, connection: 'connecting' });
        source = new SharedEventSource(
          `/api/threads/${encodeURIComponent(threadId)}/browser/events`,
          sessionId,
        );
        source.addEventListener('state', (event) => {
          if (signal.aborted) return;
          update({
            ...(JSON.parse((event as MessageEvent).data) as BrowserState),
            connection: 'connected',
          });
        });
        source.addEventListener('webrtc', (event) => {
          if (signal.aborted) return;
          stopVideo(false);
          feedId = JSON.parse((event as MessageEvent).data).id;
          attempted = false;
          syncVideo();
        });
        source.addEventListener('webrtc-end', (event) => {
          if (
            !signal.aborted &&
            peer?.attempt === JSON.parse((event as MessageEvent).data).attempt
          )
            stopVideo(false);
        });
        source.addEventListener('input-error', (event) => {
          if (signal.aborted) return;
          const error = JSON.parse((event as MessageEvent).data);
          for (const screen of screens.values()) screen.onError(error);
        });
        source.addEventListener('frame', (event) => {
          if (signal.aborted) return;
          lastFrame = JSON.parse((event as MessageEvent).data) as BrowserFrame;
          for (const listener of frames) listener(lastFrame);
        });
        source.onerror = () => {
          if (signal.aborted) return;
          source?.close();
          update({ ...state, connection: 'disconnected' });
          retry = setTimeout(connect, 3000);
        };
        const revoked = () => {
          if (signal.aborted) return;
          input.reset();
          stopVideo(false);
          source?.close();
          update({ ...emptyBrowserState, connection: 'forbidden' });
        };
        source.addEventListener('revoked', revoked);
        source.addEventListener('expired', revoked);
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        const forbidden = [
          'UNAUTHORIZED',
          'FORBIDDEN',
          'THREAD_NOT_FOUND',
          'PROJECT_NOT_FOUND',
        ].includes(apiErrorCode(error) ?? '');
        update({
          ...emptyBrowserState,
          connection: forbidden ? 'forbidden' : 'disconnected',
        });
        if (!forbidden) retry = setTimeout(connect, 3000);
      });
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) connect();
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        controller?.abort();
        feedId = undefined;
        attempted = false;
        stopVideo(false);
        clearTimeout(retry);
        source?.close();
        lastFrame = null;
        state = { ...emptyBrowserState, connection: 'connecting' };
      };
    },
    subscribeVideo(
      listener: (video: BrowserVideo | null) => void,
      preferred: boolean,
      onError: (error: unknown) => void,
    ) {
      screens.set(listener, { preferred, onError });
      if (video) listener(video);
      syncVideo();
      return () => {
        screens.delete(listener);
        syncVideo();
      };
    },
    subscribeFrames(listener: (frame: BrowserFrame | null) => void) {
      frames.add(listener);
      if (lastFrame) listener(lastFrame);
      return () => {
        frames.delete(listener);
      };
    },
    action(action: BrowserAction, signal?: AbortSignal) {
      if (action.kind === 'close') {
        if (closing) return closing;
        input.reset();
        stopVideo();
        // Shutdown must reach the server even when navigation/input is stuck.
        closing = api.threads.browser
          .action({ params: { threadId }, body: action })
          .finally(() => {
            closing = undefined;
          });
        return closing;
      }
      if (closing) return Promise.resolve();
      return input.push(action, signal);
    },
  };
}
export type BrowserResource = ReturnType<typeof createBrowserResource>;
const resources = new Map<string, BrowserResource>();
export function getBrowserResource(threadId: string, sessionId: string) {
  const key = `${sessionId}:${threadId}`;
  let resource = resources.get(key);
  if (!resource)
    resources.set(key, (resource = createBrowserResource(threadId, sessionId)));
  return resource;
}

export function browserErrorKey(error: unknown) {
  const code = apiErrorCode(error);
  if (code === 'BROWSER_TEXT_TOO_LONG') return 'browser.textTooLong';
  if (code === 'BROWSER_NOT_RUNNING') return 'browser.waitingHint';
  if (
    [
      'UNAUTHORIZED',
      'FORBIDDEN',
      'THREAD_NOT_FOUND',
      'PROJECT_NOT_FOUND',
    ].includes(code ?? '')
  )
    return 'browser.forbidden';
  return 'browser.actionFailed';
}
