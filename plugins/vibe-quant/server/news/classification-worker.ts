import type { PluginContext } from '@app/plugin-sdk/server';
import type { NewsImpactAssessment } from '../../news-types.js';
import {
  newsClassificationTimeoutMs,
  type NewsClassificationStore,
} from './classification-store.js';
import { classifyNews, type CommodityProduct } from './classify.js';

export class NewsClassificationWorker {
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private task?: Promise<void>;
  private stopped = true;
  private catalog?: { products: CommodityProduct[]; expiresAt: number };

  constructor(
    private readonly store: NewsClassificationStore,
    private readonly resolveModel: NonNullable<
      PluginContext['resolveTextModel']
    >,
    private readonly loadProducts: () => Promise<CommodityProduct[]>,
  ) {}

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }
  private schedule(ms: number) {
    this.timer = setTimeout(() => {
      const controller = new AbortController();
      this.controller = controller;
      let next = 10_000;
      this.task = this.processOne(controller.signal)
        .then((processed) => {
          if (processed) next = 250;
        })
        .catch(() => {
          if (!controller.signal.aborted)
            console.warn('[quant-news] classification queue unavailable');
        })
        .finally(() => {
          this.task = undefined;
          if (!this.stopped)
            this.schedule(controller.signal.aborted ? 0 : next);
        });
    }, ms);
    this.timer.unref();
  }
  settingsChanged() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    if (this.task) this.controller?.abort();
    else this.schedule(0);
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.controller?.abort();
    await this.task;
  }

  private async products() {
    if (!this.catalog || this.catalog.expiresAt <= Date.now()) {
      this.catalog = {
        products: await this.loadProducts(),
        expiresAt: Date.now() + 300_000,
      };
    }
    return this.catalog.products;
  }

  async processOne(signal: AbortSignal, articleIds?: readonly string[]) {
    const settings = await this.store.settings();
    if (!settings.enabled || !settings.model || signal.aborted) return false;
    const job = await this.store.claim(settings, articleIds);
    if (!job || signal.aborted) return false;
    let assessment: NewsImpactAssessment;
    try {
      if (!job.content?.trim()) throw new Error('NEWS_BODY_EMPTY');
      const model = await this.resolveModel(settings.model);
      if (!model) throw new Error('MODEL_UNAVAILABLE');
      assessment = await classifyNews(
        model,
        job,
        settings.impactThreshold,
        () => this.products(),
        AbortSignal.any([
          signal,
          AbortSignal.timeout(newsClassificationTimeoutMs),
        ]),
      );
    } catch {
      if (!signal.aborted)
        await this.store.finish(job, settings.revision, null);
      return false;
    }
    if (signal.aborted) return false;
    await this.store.finish(job, settings.revision, assessment);
    return true;
  }
}
