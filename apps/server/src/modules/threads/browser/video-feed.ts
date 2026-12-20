import { randomUUID } from 'node:crypto';
import {
  browserActionSchema,
  BrowserInputQueue,
  isBrowserInput,
  type BrowserAction,
  type BrowserEvent,
  type BrowserFrame,
} from '@aime/shared/browser';
import { ThreadError } from '../errors.js';
import { createVideoSender } from './video-sender.js';

type Sender = ReturnType<typeof createVideoSender>;
type Send = (event: string, data: unknown) => void;

// A peer only exists while its authorized SSE subscription is alive. The token
// also isolates two tabs viewing the same browser under the same login.
export class BrowserVideoFeed {
  readonly id = randomUUID();
  private latest?: BrowserFrame;
  private ready = false;
  private peer?: Sender;
  private attempt?: string;
  private opened = false;
  private playing = false;
  private timeout?: ReturnType<typeof setTimeout>;
  private inputs: BrowserInputQueue;

  constructor(
    readonly threadId: string,
    readonly sessionId: string,
    readonly userId: string,
    private send: Send,
    dispatch: (action: BrowserAction, signal: AbortSignal) => Promise<void>,
    private createSender = createVideoSender,
  ) {
    this.inputs = new BrowserInputQueue(dispatch);
  }

  get active() {
    return !!this.peer;
  }
  videoActive = () => this.playing;

  receive = (event: BrowserEvent) => {
    if (event.type === 'state') {
      this.ready = event.state.status === 'ready';
      if (!this.ready) {
        this.latest = undefined;
        this.stop();
      }
      this.send('state', event.state);
      return;
    }
    this.latest = event.frame;
    if (this.opened) this.peer?.frame(event.frame);
    if (!this.playing) this.send('frame', event.frame);
  };

  async start(attempt: string, sdp: string) {
    if (!this.ready || this.peer)
      throw new ThreadError('BROWSER_VIDEO_UNAVAILABLE', 409);
    const failed = () => {
      if (this.peer === peer) this.stop();
    };
    const peer: Sender = this.createSender(
      sdp,
      (message) => {
        if (this.peer !== peer) return;
        if (message === 'open') {
          if (!this.opened && this.latest) peer.frame(this.latest);
          this.opened = true;
          return;
        }
        if (!this.opened || !message.startsWith('input:')) return failed();
        const data = message.slice(6);
        if (data === 'playing') {
          clearTimeout(this.timeout);
          this.playing = true;
          return;
        }
        if (!this.playing) return failed();
        let value: unknown;
        try {
          value = JSON.parse(data);
        } catch {
          return failed();
        }
        const parsed = browserActionSchema.safeParse(value);
        // Navigation, resize and shutdown remain authenticated HTTP operations.
        if (!parsed.success || !isBrowserInput(parsed.data)) return failed();
        void this.inputs.push(parsed.data).catch(() => {
          if (this.peer !== peer) return;
          this.send('input-error', { code: 'BROWSER_ACTION_FAILED' });
        });
      },
      failed,
    );
    this.peer = peer;
    this.attempt = attempt;
    this.timeout = setTimeout(failed, 12000);
    try {
      const answer = await peer.start();
      if (this.peer !== peer) throw new Error('Video closed');
      return answer;
    } catch {
      failed();
      throw new ThreadError('BROWSER_VIDEO_UNAVAILABLE', 503);
    }
  }

  stop(attempt = this.attempt) {
    if (!this.peer || attempt !== this.attempt) return;
    clearTimeout(this.timeout);
    const peer = this.peer;
    this.peer = undefined;
    this.playing = false;
    this.opened = false;
    this.inputs.reset();
    peer.close();
    this.send('webrtc-end', { attempt });
    if (this.latest) this.send('frame', this.latest);
  }
}
