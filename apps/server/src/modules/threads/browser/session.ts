import type { MastraBrowser, ScreencastStream } from '@mastra/core/browser';
import type {
  BrowserAction,
  BrowserEvent,
  BrowserFrame,
  BrowserState,
} from '@aime/shared/browser';
import { emptyBrowserState } from '@aime/shared/browser';
import { ThreadBrowser } from '../browser.js';
import type { UserBrowser } from './user-browser.js';
import { ThreadError } from '../errors.js';
import { browserOperation } from './operation.js';
import { withAbortSignal } from '../../../lib/abort.js';
import { browserExecActions, type BrowserExecBinding } from './exec-actions.js';

/** Keep provider-specific navigation and text insertion outside the stream lifecycle. */
export function createBrowserDriver(
  threadId: string,
  owner: UserBrowser,
  userId = owner.userId,
) {
  const browser = new ThreadBrowser(owner, threadId, userId);
  return {
    browser,
    exec: browserExecActions(browser),
    dispose: () => browser.release(),
    withActivity: <T>(work: () => Promise<T>) =>
      owner.withActivity(work, userId),
    async action(action: BrowserAction) {
      if (action.kind === 'close') {
        await browser.closeThreadSession(threadId);
        return;
      }
      // Explicit navigation can start a fresh browser without an Agent run.
      if (action.kind === 'navigate') await browser.ensureReady();
      if (
        !browser.hasThreadSession(threadId) ||
        !browser.isBrowserRunning(threadId)
      )
        throw new ThreadError('BROWSER_NOT_RUNNING', 409);
      if (action.kind === 'mouse')
        return browser.injectMouseEvent(action.event, threadId);
      if (action.kind === 'keyboard')
        return browser.injectKeyboardEvent(action.event, threadId);
      const manager = await browser.getManagerForThread(threadId);
      if (action.kind === 'resize')
        return manager.setViewport(action.width, action.height);
      if (action.kind === 'text') {
        // CDP char events accept a single character. insertText supports paste and IME commits.
        await (
          await manager.getCDPSession()
        ).send('Input.insertText', { text: action.text });
        return;
      }
      if (action.kind === 'tab') {
        const result = await browser.tabs(
          { action: 'switch', index: action.index },
          threadId,
        );
        if (!result.success)
          throw new ThreadError('BROWSER_ACTION_FAILED', 502);
        return;
      }
      const page = manager.getPage();
      const options = {
        timeout: 15000,
        waitUntil: 'domcontentloaded' as const,
      };
      if (action.kind === 'navigate') await page.goto(action.url, options);
      else if (action.kind === 'reload') await page.reload(options);
      else if (action.kind === 'back') await page.goBack(options);
      else if (action.kind === 'forward') await page.goForward(options);
    },
    async capture(): Promise<BrowserFrame> {
      return (await browser.getManagerForThread(threadId)).captureViewport(
        'jpeg',
      );
    },
  };
}

export type BrowserDriver = {
  browser: MastraBrowser;
  action(action: BrowserAction): Promise<void>;
  capture(): Promise<BrowserFrame>;
  exec?: BrowserExecBinding;
  dispose?(): Promise<void>;
  withActivity?<T>(work: () => Promise<T>): Promise<T>;
};

/** One CDP stream per thread, independent of the number of viewers or chat sessions. */
export class ThreadBrowserSession {
  readonly browser: MastraBrowser;
  private listeners = new Set<(event: BrowserEvent) => void>();
  private videoViewers = new Set<() => boolean>();
  private stream?: ScreencastStream;
  private timer?: ReturnType<typeof setInterval>;
  private pending: Promise<unknown> = Promise.resolve();
  // Agent calls serialize independently so manual input and preview can continue during a wait.
  private execPending: Promise<unknown> = Promise.resolve();
  private execLifetime = new AbortController();
  private disposed = false;
  private lastFrame?: BrowserFrame;
  private frameAt = 0;
  private frameTimer?: ReturnType<typeof setTimeout>;
  private refreshing?: Promise<void>;
  private wasRunning = false;
  private unsubscribeClosed?: () => void;
  private generation = 0;
  private closing?: Promise<void>;

  constructor(
    readonly threadId: string,
    private driver: BrowserDriver,
  ) {
    this.browser = driver.browser;
    this.unsubscribeClosed = this.browser.onBrowserClosed?.(() => {
      this.invalidate();
      this.wasRunning = true;
      this.emit({
        type: 'state',
        state: { ...emptyBrowserState, status: 'closed' },
      });
      void this.stopStream().catch(() => {});
    }, threadId);
  }

  isRunning() {
    return (
      !this.disposed &&
      this.browser.hasThreadSession(this.threadId) &&
      this.browser.isBrowserRunning(this.threadId)
    );
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const generation = this.generation;
    const next = this.pending
      .catch(() => {})
      .then(() => {
        if (generation !== this.generation || this.disposed || this.closing)
          throw new ThreadError('BROWSER_NOT_RUNNING', 409);
        return work();
      });
    this.pending = next;
    return next;
  }

  private invalidate() {
    this.execLifetime.abort(new Error('Browser closed'));
    this.execLifetime = new AbortController();
    this.execPending = Promise.resolve();
    this.generation++;
    this.pending = Promise.resolve();
    this.refreshing = undefined;
  }

  async state(): Promise<BrowserState> {
    const running = this.isRunning();
    const state = running
      ? await browserOperation(
          'read browser state',
          this.browser.getBrowserState(this.threadId),
        )
      : null;
    return {
      ...emptyBrowserState,
      status: running ? 'ready' : this.wasRunning ? 'closed' : 'waiting',
      url: state?.tabs[state.activeTabIndex]?.url ?? '',
      tabs: state?.tabs ?? [],
      activeTabIndex: state?.activeTabIndex ?? 0,
    };
  }

  private emit(event: BrowserEvent) {
    for (const listener of this.listeners) listener(event);
  }

  private async stopStream() {
    clearTimeout(this.frameTimer);
    this.frameTimer = undefined;
    const stream = this.stream;
    this.stream = undefined;
    this.lastFrame = undefined;
    if (stream) await browserOperation('stop screencast', stream.stop(), 2_000);
  }

  private refresh() {
    if (this.closing || this.disposed) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    const generation = this.generation;
    const current = () =>
      generation === this.generation && !this.disposed && !this.closing;
    const refreshing = this.serial(async () => {
      if (this.disposed || !this.listeners.size) {
        await this.stopStream();
        return;
      }
      const state = await this.state();
      if (!current()) return;
      this.emit({ type: 'state', state });
      if (state.status !== 'ready') {
        await this.stopStream();
        return;
      }
      this.wasRunning = true;
      if (this.stream?.isActive()) return;
      await this.stopStream();
      if (!current()) return;
      const stream = await this.browser.startScreencastIfBrowserActive({
        threadId: this.threadId,
        format: 'jpeg',
        quality: 65,
        maxWidth: 1280,
        maxHeight: 720,
        // CDP only reports changes. Sampling can permanently miss the last
        // paint of a click, caret update, or tab switch on a static page.
        everyNthFrame: 1,
      });
      if (!stream) return;
      if (!current()) {
        await browserOperation('stop stale screencast', stream.stop(), 2_000);
        return;
      }
      this.stream = stream;
      stream.on('frame', (frame) => {
        if (this.stream !== stream || !current()) return;
        const now = Date.now();
        this.lastFrame = frame;
        const deliver = () => {
          this.frameTimer = undefined;
          this.frameAt = Date.now();
          if (this.lastFrame && this.stream === stream && !this.disposed)
            this.emit({ type: 'frame', frame: this.lastFrame });
        };
        const interval = [...this.videoViewers].some((active) => active())
          ? 40
          : 80;
        const remaining = interval - (now - this.frameAt);
        if (remaining <= 0) {
          clearTimeout(this.frameTimer);
          deliver();
        } else this.frameTimer ??= setTimeout(deliver, remaining);
      });
      stream.on('error', () => {
        if (this.stream === stream) {
          this.emit({ type: 'state', state: { ...state, status: 'error' } });
          void this.serial(() => this.stopStream()).catch(() => {});
        }
      });
      // Seed static pages and late subscribers; CDP may emit its first frame before start resolves.
      const frame = await browserOperation(
        'capture browser frame',
        this.driver.capture(),
      );
      if (this.stream === stream && current() && !this.lastFrame) {
        this.lastFrame = frame;
        this.emit({ type: 'frame', frame });
      }
    })
      .catch(() => {
        if (!current()) return;
        this.emit({
          type: 'state',
          state: { ...emptyBrowserState, status: 'error' },
        });
        void this.serial(() => this.stopStream()).catch(() => {});
      })
      .finally(() => {
        if (this.refreshing === refreshing) this.refreshing = undefined;
      });
    this.refreshing = refreshing;
    return refreshing;
  }

  subscribe(
    listener: (event: BrowserEvent) => void,
    videoActive?: () => boolean,
  ) {
    this.listeners.add(listener);
    if (videoActive) this.videoViewers.add(videoActive);
    if (this.lastFrame && this.isRunning())
      listener({ type: 'frame', frame: this.lastFrame });
    if (!this.timer) {
      this.timer = setInterval(() => void this.refresh(), 1000);
      this.timer.unref();
    }
    void this.refresh();
    return () => {
      this.listeners.delete(listener);
      if (videoActive) this.videoViewers.delete(videoActive);
      if (!this.listeners.size) {
        clearInterval(this.timer);
        this.timer = undefined;
        void this.serial(async () => {
          if (!this.listeners.size) await this.stopStream();
        }).catch(() => {});
      }
    };
  }

  async exec(operation: string, input: unknown, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.disposed) throw new ThreadError('BROWSER_NOT_RUNNING', 409);
    if (operation === 'close')
      return withAbortSignal(signal, () => this.action({ kind: 'close' }));
    if (this.closing) throw new ThreadError('BROWSER_NOT_RUNNING', 409);
    const dispatch = this.driver.exec;
    if (!dispatch) throw new Error('Browser automation is unavailable');
    const lifetime = this.execLifetime.signal;
    const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
    const enqueue = () => {
      const next = this.execPending
        .catch(() => {})
        .then(() =>
          withAbortSignal(active, () => dispatch(operation, input, active)),
        );
      this.execPending = next;
      return next;
    };
    // Even queued work counts as activity. An aborted queue entry checks its signal
    // again when it reaches the front and never dispatches a late command.
    return withAbortSignal(active, () =>
      this.driver.withActivity ? this.driver.withActivity(enqueue) : enqueue(),
    );
  }

  async action(action: BrowserAction, signal?: AbortSignal) {
    if (action.kind === 'close') {
      if (this.closing) return this.closing;
      if (this.disposed) throw new ThreadError('BROWSER_NOT_RUNNING', 409);
      this.invalidate();
      // Closing the pages interrupts stuck screenshots and CDP calls.
      // Never queue it behind refresh or wait for screencast teardown first.
      void this.stopStream().catch(() => {});
      this.closing = browserOperation(
        'close browser',
        this.driver.action(action),
        10_000,
      )
        .then(() => {
          this.wasRunning = true;
          this.emit({
            type: 'state',
            state: { ...emptyBrowserState, status: 'closed' },
          });
        })
        .catch((error: unknown) => {
          this.emit({
            type: 'state',
            state: { ...emptyBrowserState, status: 'error' },
          });
          throw error;
        })
        .finally(() => {
          this.closing = undefined;
        });
      return this.closing;
    }
    const input = () =>
      this.serial(async () => {
        if (signal?.aborted) return;
        if (this.disposed) throw new ThreadError('BROWSER_NOT_RUNNING', 409);
        await browserOperation(
          'browser input',
          this.driver.action(action),
          20_000,
        );
        const stream = this.stream;
        if (
          action.kind === 'resize' &&
          stream?.isActive() &&
          this.listeners.size &&
          (this.lastFrame?.viewport.width !== action.width ||
            this.lastFrame.viewport.height !== action.height)
        ) {
          // A static page may never send another sampled CDP frame after resizing.
          const previous = this.lastFrame;
          const frame = await browserOperation(
            'capture resized browser frame',
            this.driver.capture(),
          );
          if (
            stream === this.stream &&
            !this.disposed &&
            this.lastFrame === previous
          ) {
            clearTimeout(this.frameTimer);
            this.frameTimer = undefined;
            this.frameAt = Date.now();
            this.lastFrame = frame;
            this.emit({ type: 'frame', frame });
          }
        }
      });
    // Include time queued behind preview work, without keeping passive viewers alive.
    await (this.driver.withActivity && action.kind !== 'resize'
      ? this.driver.withActivity(input)
      : input());
    // Input must not wait for another screenshot or state query.
    if (!['mouse', 'keyboard', 'text', 'resize'].includes(action.kind))
      void this.refresh();
  }

  async dispose() {
    this.disposed = true;
    this.invalidate();
    this.unsubscribeClosed?.();
    clearInterval(this.timer);
    void this.stopStream().catch(() => {});
    try {
      await browserOperation(
        'release browser session',
        this.driver.dispose ? this.driver.dispose() : this.browser.close(),
        10_000,
      );
      this.emit({
        type: 'state',
        state: { ...emptyBrowserState, status: 'closed' },
      });
    } finally {
      this.listeners.clear();
      this.videoViewers.clear();
    }
  }
}
