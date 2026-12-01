import { setTimeout as sleep } from 'node:timers/promises';
import type { WeixinChannels } from './weixin.js';

export class WeixinWorker {
  private controller?: AbortController;
  private workers: Promise<void>[] = [];
  constructor(private channels: WeixinChannels) {}
  start() {
    if (this.controller) return;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.workers = Array.from({ length: 4 }, () => this.run(signal));
  }
  async stop() {
    this.controller?.abort();
    await Promise.all(this.workers);
    this.controller = undefined;
  }
  private async run(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        if (await this.channels.pollOne(signal)) continue;
      } catch {
        if (!signal.aborted)
          console.error('Weixin channel polling database unavailable');
      }
      await sleep(5000, undefined, { signal }).catch(() => {});
    }
  }
}
