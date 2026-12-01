import { setTimeout as sleep } from 'node:timers/promises';
import type { ToolsInput } from '@mastra/core/agent';
import type { ChannelReplyTarget } from './targets.js';
import type { WeixinChannels } from './weixin.js';

export class WeixinWorker {
  private controller?: AbortController;
  private workers: Promise<void>[] = [];
  constructor(private channels: WeixinChannels) {}
  async replyTools(
    target: ChannelReplyTarget,
    actor: string,
  ): Promise<ToolsInput> {
    const signal = this.controller?.signal;
    if (!signal || signal.aborted) return {};
    return this.channels.replies.tools(target, actor, signal);
  }
  start() {
    if (this.controller) return;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.workers = Array.from({ length: 4 }, () =>
      this.run(signal, () => this.channels.pollOne(signal), 5000),
    );
    // Long-poll requests can all be busy while a conversation becomes quiet.
    this.workers.push(
      this.run(signal, () => this.channels.inbox.flushOne(signal), 500),
    );
  }
  async stop() {
    this.controller?.abort();
    await Promise.all(this.workers);
    this.controller = undefined;
  }
  private async run(
    signal: AbortSignal,
    work: () => Promise<boolean>,
    interval: number,
  ) {
    while (!signal.aborted) {
      try {
        if (await work()) continue;
      } catch {
        if (!signal.aborted) console.error('Weixin channel worker unavailable');
      }
      await sleep(interval, undefined, { signal }).catch(() => {});
    }
  }
}
