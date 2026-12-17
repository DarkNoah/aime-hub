import type { ThreadCommandOutput } from '@aime/shared/threads';

const TAIL_LENGTH = 64 * 1024;

/** A read-only transcript, independent of write_stdin's consumable buffer. */
export class CommandOutputPreview {
  private tail = '';
  private length = 0;
  private observers = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private exitCode?: number;

  append(data: string) {
    this.length += data.length;
    this.tail += data;
    if (this.tail.length > TAIL_LENGTH) {
      let start = this.tail.length - TAIL_LENGTH;
      // Keep a surrogate pair together at the start of the window.
      if ((this.tail.charCodeAt(start) & 0xfc00) === 0xdc00) start++;
      this.tail = this.tail.slice(start);
    }
    if (this.observers.size && !this.timer)
      this.timer = setTimeout(() => this.flush(), 150);
  }

  subscribe(send: (frame: ThreadCommandOutput) => void) {
    let cursor = 0;
    const update = () => {
      const keep = Math.max(0, this.tail.length - (this.length - cursor));
      cursor = this.length;
      send({
        keep,
        output: this.tail.slice(keep),
        truncated: this.length > this.tail.length,
        exitCode: this.exitCode,
      });
    };
    update();
    if (this.exitCode === undefined) this.observers.add(update);
    return () => {
      this.observers.delete(update);
    };
  }

  private flush() {
    this.timer = undefined;
    for (const update of this.observers) update();
  }

  finish(exitCode?: number) {
    clearTimeout(this.timer);
    this.exitCode = exitCode;
    this.flush();
    this.observers.clear();
  }
}
