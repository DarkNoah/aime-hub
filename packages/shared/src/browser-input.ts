import type { BrowserAction } from './browser.js';

export function isBrowserInput(action: BrowserAction) {
  return ['mouse', 'keyboard', 'text'].includes(action.kind);
}

// Only adjacent, unsent updates may collapse. A button or key transition is a
// barrier, including when a drag ends while the transport is still busy.
function merge(
  previous: BrowserAction,
  next: BrowserAction,
): BrowserAction | undefined {
  if (
    previous.kind === 'text' &&
    next.kind === 'text' &&
    previous.text.length + next.text.length <= 10000
  )
    return { kind: 'text', text: previous.text + next.text };
  if (previous.kind !== 'mouse' || next.kind !== 'mouse') return;
  const a = previous.event;
  const b = next.event;
  if (a.type !== b.type || a.button !== b.button || a.modifiers !== b.modifiers)
    return;
  if (b.type === 'mouseMoved') return next;
  if (b.type !== 'mouseWheel') return;
  const deltaX = (a.deltaX ?? 0) + (b.deltaX ?? 0);
  const deltaY = (a.deltaY ?? 0) + (b.deltaY ?? 0);
  if (Math.abs(deltaX) > 10000 || Math.abs(deltaY) > 10000) return;
  return { kind: 'mouse', event: { ...b, deltaX, deltaY } };
}

type Entry = {
  action: BrowserAction;
  signal?: AbortSignal;
  done: Promise<void>;
};

/** Bounded queue for the HTTP fallback and the receiving end of the ordered data channel. */
export class BrowserInputQueue {
  private tail?: Entry;
  private running = Promise.resolve();
  private pending = 0;
  private lifetime = new AbortController();

  constructor(
    private dispatch: (
      action: BrowserAction,
      signal: AbortSignal,
    ) => Promise<void>,
  ) {}

  reset() {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.tail = undefined;
    this.running = Promise.resolve();
    this.pending = 0;
  }

  push(action: BrowserAction, signal?: AbortSignal) {
    const previous = this.tail;
    if (previous && !signal && !previous.signal) {
      const merged = merge(previous.action, action);
      if (merged) {
        previous.action = merged;
        return previous.done;
      }
    }
    const release =
      (action.kind === 'mouse' && action.event.type === 'mouseReleased') ||
      (action.kind === 'keyboard' && action.event.type === 'keyUp');
    if (this.pending >= (release ? 80 : 64))
      return Promise.reject(new Error('BROWSER_INPUT_QUEUE_FULL'));
    const lifetime = this.lifetime.signal;
    this.pending++;
    const entry: Entry = { action, signal, done: Promise.resolve() };
    entry.done = this.running
      .catch(() => {})
      .then(async () => {
        if (this.tail === entry) this.tail = undefined;
        if (lifetime.aborted || signal?.aborted) return;
        const active = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
        try {
          await this.dispatch(entry.action, active);
        } catch (error) {
          if (!active.aborted) throw error;
        }
      })
      .finally(() => {
        if (!lifetime.aborted) this.pending--;
      });
    this.running = entry.done;
    this.tail = entry;
    return entry.done;
  }
}
