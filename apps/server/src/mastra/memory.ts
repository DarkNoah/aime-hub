import { createHash } from 'node:crypto';
import { Memory } from '@mastra/memory';
import { MastraError } from '@mastra/core/error';
import type { MastraVector } from '@mastra/core/vector';
import { NoSuchModelError } from 'ai';
import type { ProviderService } from '../modules/providers/service.js';
import { ProviderError } from '../modules/providers/network.js';

type MemoryConfig = NonNullable<ConstructorParameters<typeof Memory>[0]>;
export type ChatMemoryConfig = MemoryConfig & { embeddingReference?: string };
export type ResolveMemoryConfig = () => Promise<ChatMemoryConfig>;

// Mastra's default index name only includes the vector dimension. Models with
// equal dimensions still need separate indexes, including direct recall/saves.
export class ChatMemory extends Memory {
  private readonly embeddingReference?: string;
  private embeddingFailure?: Error;

  constructor({ embeddingReference, ...config }: ChatMemoryConfig) {
    super(config);
    this.embeddingReference = embeddingReference;
    if (this.embedder && this.threadConfig.semanticRecall) {
      const model = this.embedder;
      let dimension = config.embeddingDimension;
      const doEmbed = async (options: {
        values: string[];
        abortSignal?: AbortSignal;
      }) => {
        options.abortSignal?.throwIfAborted();
        if (this.embeddingFailure) throw this.embeddingFailure;
        try {
          const result = await model.doEmbed(options);
          const size = dimension ?? result.embeddings[0]?.length;
          if (
            !size ||
            result.embeddings.length !== options.values.length ||
            result.embeddings.some(
              (vector) =>
                vector.length !== size || !vector.every(Number.isFinite),
            )
          )
            throw new Error('Invalid chat memory embedding dimensions');
          dimension = size;
          return result;
        } catch (cause) {
          options.abortSignal?.throwIfAborted();
          if (!this.embeddingFailure) {
            this.embeddingFailure = new Error(
              'Chat memory embedding unavailable',
              { cause },
            );
            this.threadConfig = { ...this.threadConfig, semanticRecall: false };
            this.logger.warn(
              'Skipping semantic recall for this chat memory instance',
              {
                model: embeddingReference ?? model.modelId,
                reason:
                  cause instanceof Error
                    ? cause.message
                    : 'Embedding request failed',
              },
            );
          }
          throw this.embeddingFailure;
        }
      };
      // Provider models may expose SDK capabilities through prototype getters.
      this.embedder = new Proxy(model, {
        get: (target, key) =>
          key === 'doEmbed' ? doEmbed : Reflect.get(target, key, target),
      });
    }
  }

  override getMergedThreadConfig(
    config?: Parameters<Memory['getMergedThreadConfig']>[0],
  ) {
    const merged = super.getMergedThreadConfig(config);
    return this.embeddingFailure
      ? { ...merged, semanticRecall: false as const }
      : merged;
  }

  private embeddingFailed(error: unknown) {
    return (
      !!this.embeddingFailure &&
      (error === this.embeddingFailure ||
        (error instanceof MastraError &&
          error.id === 'MASTRA_MEMORY_GET_EMBEDDING_DIMENSION_FAILED'))
    );
  }

  // Rebuild only the processor list. Restarting the agent could repeat tools.
  private async resolveProcessors<T>(resolve: () => Promise<T>) {
    try {
      return await resolve();
    } catch (error) {
      if (!this.embeddingFailed(error)) throw error;
      return resolve();
    }
  }

  override getInputProcessors(
    ...args: Parameters<Memory['getInputProcessors']>
  ) {
    return this.resolveProcessors(() => super.getInputProcessors(...args));
  }

  override getOutputProcessors(
    ...args: Parameters<Memory['getOutputProcessors']>
  ) {
    return this.resolveProcessors(() => super.getOutputProcessors(...args));
  }

  override async recall(args: Parameters<Memory['recall']>[0]) {
    try {
      return await super.recall(args);
    } catch (error) {
      if (!args.vectorSearchString || !this.embeddingFailed(error)) throw error;
      return super.recall({ ...args, vectorSearchString: undefined });
    }
  }

  override async saveMessages(args: Parameters<Memory['saveMessages']>[0]) {
    try {
      return await super.saveMessages(args);
    } catch (error) {
      if (!this.embeddingFailed(error)) throw error;
      // Mastra commits message rows before it indexes them. Return the stored
      // projection without issuing a second write or firing save listeners twice.
      const store = await this.getMemoryStore();
      const { messages } = await store.listMessagesById({
        messageIds: args.messages.map((message) => message.id),
      });
      const byId = new Map(messages.map((message) => [message.id, message]));
      return {
        messages: args.messages.flatMap(({ id, threadId, resourceId }) => {
          const row = byId.get(id);
          return row &&
            row.threadId === threadId &&
            row.resourceId === resourceId
            ? [row]
            : [];
        }),
      };
    }
  }

  protected override getEmbeddingIndexName(dimensions?: number) {
    // Memory calls this without dimensions to discover all message indexes for
    // deletion/update. Keep that shared prefix so old model indexes are cleaned.
    if (!this.embeddingReference || dimensions === undefined)
      return super.getEmbeddingIndexName(dimensions);
    const model = createHash('sha256')
      .update(this.embeddingReference)
      .digest('hex')
      .slice(0, 24);
    return `memory_messages_${model}_${dimensions}`;
  }
}

export async function resolveMemoryConfig(
  providers: Pick<ProviderService, 'getDefaults' | 'getEmbeddingModel'>,
  vector: MastraVector,
): Promise<ChatMemoryConfig> {
  const { embeddingModel: reference } = await providers.getDefaults();
  // Keep the vector store attached for cleanup even after embeddings are disabled.
  const disabled = {
    vector,
    options: { semanticRecall: false },
  } satisfies ChatMemoryConfig;
  // An unset default explicitly disables recall; other enabled models are not
  // permission to turn it back on or select a different embedding space.
  if (!reference) return disabled;

  try {
    const embedder = await providers.getEmbeddingModel(reference);
    return {
      vector,
      // Mastra bundles a separate AI SDK V2 metadata type; both SDK V2/V3
      // embedding contracts are supported at runtime without an adapter.
      embedder: embedder as MemoryConfig['embedder'],
      embeddingReference: reference,
      options: {
        semanticRecall: {
          topK: 3,
          messageRange: 2,
          scope: 'resource',
        },
      },
    } satisfies ChatMemoryConfig;
  } catch (error) {
    // A removed/disabled/unsupported model is unavailable. Database and other
    // unexpected failures must remain visible instead of silently disabling recall.
    if (
      NoSuchModelError.isInstance(error) ||
      (error instanceof ProviderError &&
        ['NOT_FOUND', 'INVALID_MODEL', 'PROVIDER_CONFIG_ONLY'].includes(
          error.code,
        ))
    )
      return disabled;
    throw error;
  }
}
