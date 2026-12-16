import { randomUUID } from 'node:crypto';
import { isAlibabaProvider } from '@aime/shared/alibaba';
import { parseProviderMetadata } from '@aime/shared/provider-configuration';
import {
  createProviderInstance,
  getProviderConfiguration,
  getProviderConfigurations,
} from '../../mastra/providers/registry.js';
import { z } from 'zod';
import type { DataSource, EntityManager } from 'typeorm';
import { Provider, ProviderModel, Setting } from '@aime/db';
import {
  modelInputSchema,
  modelReference,
  type ModelDefaults,
  type ModelInput,
  type ProviderInput,
  normalizeModelDefaults,
  type AvailableModels,
  providerGroup,
  isOcrProvider,
  providerSupportsModels,
  providerModelTypes,
  defaultModelKeys,
  defaultModelTypes,
  defaultWebProviderKeys,
  defaultWebProviderTools,
  providerSupportsWebTool,
  modelSupportsType,
  modelTypeSchema,
} from '@aime/shared/providers';
import { ProviderError, requestProviderJson } from './network.js';
import type { requestWebResource } from '../../mastra/web/request.js';
import type { ProviderConfig } from '../../mastra/providers/base-provider.js';
import {
  defaultLocalOcrReference,
  isLocalOcrReference,
  localOcrModel,
  localOcrProvider,
} from '../../mastra/providers/local-ocr.js';

const settingsId = 'models';
const modelKeys = defaultModelKeys;
const discoverySchema = z.object({
  data: z
    .array(
      z.object({
        id: modelInputSchema.shape.id,
        name: z.string().optional(),
        modelType: modelTypeSchema.optional(),
        metadata: modelInputSchema.shape.metadata.removeDefault().optional(),
        modalitiesInput: modelInputSchema.shape.modalitiesInput
          .removeDefault()
          .optional(),
        modalitiesOutput: modelInputSchema.shape.modalitiesOutput
          .removeDefault()
          .optional(),
        limitContext: modelInputSchema.shape.limitContext
          .removeDefault()
          .optional(),
      }),
    )
    .max(10000),
});
const catalogSchema = z.record(
  z.string(),
  z.object({ models: z.record(z.string(), z.record(z.string(), z.unknown())) }),
);
type RequestJson = typeof requestProviderJson;
type RequestTiming = Pick<ProviderConfig, 'timeoutMs'>;

function catalogLookup(catalog: unknown) {
  const parsed = catalogSchema.safeParse(catalog);
  const exact = new Map<string, Record<string, unknown>>();
  const suffix = new Map<string, Record<string, unknown>>();
  if (parsed.success) {
    for (const key of Object.keys(parsed.data).sort()) {
      for (const model of Object.values(parsed.data[key]!.models)) {
        if (typeof model.id !== 'string') continue;
        if (!exact.has(model.id)) exact.set(model.id, model);
        const last = model.id.split('/').at(-1)!;
        if (!suffix.has(last)) suffix.set(last, model);
      }
    }
  }
  return (id: string) => exact.get(id) ?? suffix.get(id.split('/').at(-1)!);
}

export function matchCatalogModel(
  id: string,
  catalog: unknown,
): Partial<ModelInput> {
  return catalogFields(id, catalogLookup(catalog)(id));
}

function catalogFields(
  id: string,
  raw: Record<string, unknown> | undefined,
): Partial<ModelInput> {
  const result: Record<string, unknown> = {};
  const normalizedId = id.toLowerCase();
  if (normalizedId.includes('embedding')) result.modelType = 'embedding';
  else if (normalizedId.includes('rerank')) result.modelType = 'rerank';
  else if (normalizedId.includes('asr')) result.modelType = 'asr';
  if (!raw) return result as Partial<ModelInput>;
  const modalities = raw.modalities as
    { input?: unknown; output?: unknown } | undefined;
  const limit = raw.limit as
    { context?: unknown; output?: unknown } | undefined;
  const fields = {
    name: raw.name,
    description: raw.description,
    modalitiesInput: modalities?.input,
    modalitiesOutput: modalities?.output,
    reasoning: raw.reasoning,
    toolCall: raw.tool_call,
    limitContext: limit?.context,
    limitOutput: limit?.output,
  };
  result.metadata = raw;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const schema =
      modelInputSchema.shape[key as keyof typeof modelInputSchema.shape];
    const checked = schema.safeParse(value);
    if (checked.success) result[key] = checked.data;
  }
  return result as Partial<ModelInput>;
}

export class ProviderService {
  private activeSyncs = new Set<string>();
  constructor(
    private database: DataSource,
    private requestJson: RequestJson = requestProviderJson,
    private requestResource?: typeof requestWebResource,
  ) {}

  private async write<T>(
    action: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.database.transaction(async (manager) => {
      // Serialize configuration changes, including default references and sync commits.
      await manager.query('SELECT pg_advisory_xact_lock(72419021)');
      return action(manager);
    });
  }
  private async requireProvider(manager: EntityManager, id: string) {
    const provider = await manager.findOneBy(Provider, { id });
    if (!provider) throw new ProviderError('NOT_FOUND', 404);
    return provider;
  }
  private assertModelProvider(provider: Provider) {
    if (!providerSupportsModels(provider.type))
      throw new ProviderError('PROVIDER_CONFIG_ONLY');
  }
  private async defaults(manager: EntityManager): Promise<ModelDefaults> {
    return normalizeModelDefaults(
      (await manager.findOneBy(Setting, { id: settingsId }))?.value,
    );
  }
  private async assertUnused(
    manager: EntityManager,
    providerId: string,
    modelId?: string,
  ) {
    const settings = await this.defaults(manager);
    if (
      modelKeys.some((key) =>
        modelId === undefined
          ? settings[key]?.startsWith(`${providerId}/`)
          : settings[key] === modelReference(providerId, modelId),
      ) ||
      (modelId === undefined &&
        defaultWebProviderKeys.some((key) => settings[key] === providerId))
    )
      throw new ProviderError('MODEL_IN_USE', 409);
  }
  private publicProvider(provider: Provider, modelCount: number) {
    return {
      id: provider.id,
      name: provider.name,
      type: provider.type,
      baseUrl: provider.baseUrl,
      enabled: provider.enabled,
      metadata: provider.metadata,
      hasApiKey: !!provider.apiKey,
      createdAt: provider.createdAt,
      updatedAt: provider.updatedAt,
      modelCount,
    };
  }
  async listProviders() {
    const providers = await this.database
      .getRepository(Provider)
      .createQueryBuilder('provider')
      .addSelect('provider.apiKey')
      .orderBy('provider.createdAt', 'DESC')
      .getMany();
    const counts = await this.database
      .getRepository(ProviderModel)
      .createQueryBuilder('model')
      .select('model.providerId', 'providerId')
      .addSelect('COUNT(*)', 'count')
      .groupBy('model.providerId')
      .getRawMany<{ providerId: string; count: string }>();
    return providers.map((provider) =>
      this.publicProvider(
        provider,
        Number(
          counts.find((count) => count.providerId === provider.id)?.count ?? 0,
        ),
      ),
    );
  }
  async listAvailableModels(): Promise<AvailableModels> {
    // One query keeps provider/model availability consistent and avoids N+1 reads.
    // TypeORM excludes soft-deleted providers and joined models automatically.
    const providers = await this.database
      .getRepository(Provider)
      .createQueryBuilder('provider')
      .leftJoinAndMapMany(
        'provider.models',
        ProviderModel,
        'model',
        'model.providerId = provider.id AND model.enabled = :enabled',
        { enabled: true },
      )
      .where('provider.enabled = :enabled', { enabled: true })
      .orderBy('provider.createdAt', 'DESC')
      .addOrderBy('provider.id', 'ASC')
      .addOrderBy('model.id', 'ASC')
      .getMany();
    const defaults = await this.getDefaults();
    return {
      defaults: {
        defaultModel: defaults.defaultModel,
        thinkingMode: defaults.thinkingMode,
      },
      providers: providers
        .filter((provider) => providerSupportsModels(provider.type))
        .map((provider) => ({
          id: provider.id,
          name: provider.name,
          type: provider.type,
          enabled: provider.enabled,
          models: (provider as Provider & { models: ProviderModel[] }).models
            .filter(
              (model) =>
                providerModelTypes(provider.type).includes(model.modelType) &&
                (model.modelType !== 'video' ||
                  modelSupportsType(model, 'video')),
            )
            .map((model) => ({
              providerId: model.providerId,
              id: model.id,
              modelType: model.modelType,
              name: model.name,
              displayName: model.displayName,
              description: model.description,
              enabled: model.enabled,
              modalitiesInput: model.modalitiesInput,
              modalitiesOutput: model.modalitiesOutput,
              reasoning: model.reasoning,
              toolCall: model.toolCall,
              limitContext: model.limitContext,
              limitOutput: model.limitOutput,
            })),
        }))
        .concat(localOcrProvider),
    };
  }
  private async getProviderRecord(id: string) {
    const provider = await this.database
      .getRepository(Provider)
      .createQueryBuilder('provider')
      .addSelect('provider.apiKey')
      .where('provider.id = :id', { id })
      .getOne();
    if (!provider) throw new ProviderError('NOT_FOUND', 404);
    return provider;
  }
  getConfigurations() {
    return getProviderConfigurations();
  }

  private normalizeMetadata(type: string, metadata: Record<string, unknown>) {
    try {
      return parseProviderMetadata(
        getProviderConfiguration(type).fields,
        metadata,
      );
    } catch {
      throw new ProviderError('VALIDATION_ERROR');
    }
  }

  private createProviderInstance(provider: Provider) {
    this.assertModelProvider(provider);
    return createProviderInstance(provider, {
      requestJson: this.requestJson,
      requestResource: this.requestResource,
    });
  }
  async getProviderInstance(id: string, options?: RequestTiming) {
    const provider = await this.getProviderRecord(id);
    if (!provider.enabled) throw new ProviderError('INVALID_MODEL');
    return this.createProviderInstance({ ...provider, ...options });
  }

  async resolveTextModel(reference: string) {
    try {
      const model = await this.getModel(reference);
      if (!model.enabled || !modelSupportsType(model, 'language')) return null;
      const provider = await this.getProviderInstance(model.providerId);
      return provider.languageModel(model.id);
    } catch (error) {
      if (
        error instanceof ProviderError &&
        ['NOT_FOUND', 'INVALID_MODEL', 'PROVIDER_CONFIG_ONLY'].includes(
          error.code,
        )
      )
        return null;
      throw error;
    }
  }

  private async resolveDefaultModel(
    key:
      | 'embeddingModel'
      | 'rerankModel'
      | 'speechModel'
      | 'asrModel'
      | 'model3dModel'
      | 'videoModel'
      | 'ocrModel',
    reference?: string,
    options?: RequestTiming,
  ) {
    const ref = reference ?? (await this.getDefaults())[key];
    if (!ref) throw new ProviderError('INVALID_MODEL');
    const model = await this.getModel(ref);
    if (!model.enabled || !modelSupportsType(model, defaultModelTypes[key]))
      throw new ProviderError('INVALID_MODEL');
    return {
      provider: await this.getProviderInstance(model.providerId, options),
      modelId: model.id,
      modelName: model.name,
      metadata: model.metadata,
      modalitiesInput: model.modalitiesInput,
    };
  }

  async getEmbeddingModel(reference?: string, options?: RequestTiming) {
    const { provider, modelId } = await this.resolveDefaultModel(
      'embeddingModel',
      reference,
      options,
    );
    return provider.embeddingModel(modelId);
  }

  async getRerankModel(reference?: string) {
    const { provider, modelId } = await this.resolveDefaultModel(
      'rerankModel',
      reference,
    );
    return provider.rerankingModel(modelId);
  }

  async getImageEmbeddingModel(reference?: string, options?: RequestTiming) {
    const { provider, modelId, modalitiesInput } =
      await this.resolveDefaultModel('embeddingModel', reference, options);
    return modalitiesInput.includes('image')
      ? provider.imageEmbeddingModel(modelId)
      : null;
  }

  async getSpeechModel(reference?: string) {
    const { provider, modelId, modelName, metadata } =
      await this.resolveDefaultModel('speechModel', reference);
    return provider.speechModel(modelId, { modelName, metadata });
  }

  async getTranscriptionModel(reference?: string) {
    const { provider, modelId } = await this.resolveDefaultModel(
      'asrModel',
      reference,
    );
    return provider.transcriptionModel(modelId);
  }
  async getOcrModel(reference?: string) {
    const ref =
      reference ??
      (await this.getDefaults()).ocrModel ??
      defaultLocalOcrReference;
    const local = localOcrModel(ref);
    if (local) return local;
    const { provider, modelId } = await this.resolveDefaultModel(
      'ocrModel',
      ref,
    );
    return provider.ocrModel(modelId);
  }
  async getVideoModel(reference?: string) {
    const { provider, modelId } = await this.resolveDefaultModel(
      'videoModel',
      reference,
    );
    return provider.videoModel(modelId);
  }
  async get3DModel(reference?: string) {
    const { provider, modelId } = await this.resolveDefaultModel(
      'model3dModel',
      reference,
    );
    return provider.model3d(modelId);
  }
  // Server-only persisted configuration, including credentials, for model clients.
  async getProvider(id: string) {
    const provider = await this.getProviderRecord(id);
    const models = await this.database.manager.find(ProviderModel, {
      where: { providerId: id },
      order: { id: 'ASC' },
    });
    return { ...provider, models };
  }
  async getPublicProvider(id: string) {
    const provider = await this.getProvider(id);
    return {
      ...this.publicProvider(provider, provider.models.length),
      models: provider.models,
    };
  }
  async getModel(reference: string) {
    const slash = reference.indexOf('/');
    if (slash < 1) throw new ProviderError('INVALID_MODEL');
    const providerId = reference.slice(0, slash);
    const provider = await this.requireProvider(
      this.database.manager,
      providerId,
    );
    this.assertModelProvider(provider);
    const model = await this.database.manager.findOneBy(ProviderModel, {
      providerId,
      id: reference.slice(slash + 1),
    });
    if (!model) throw new ProviderError('NOT_FOUND', 404);
    if (!providerModelTypes(provider.type).includes(model.modelType))
      throw new ProviderError('INVALID_MODEL');
    return {
      ...model,
      supportsImageInput: model.modalitiesInput.includes('image'),
      supportsVideoInput: model.modalitiesInput.includes('video'),
      supportsAudioInput: model.modalitiesInput.includes('audio'),
      context: model.limitContext,
    };
  }
  async createProvider(input: ProviderInput) {
    const metadata = this.normalizeMetadata(input.type, input.metadata);
    const id = randomUUID();
    await this.write((manager) =>
      manager.save(
        Provider,
        manager.create(Provider, {
          ...input,
          metadata,
          id,
          apiKey: input.apiKey || null,
        }),
      ),
    );
    return this.getPublicProvider(id);
  }
  async updateProvider(id: string, input: Partial<ProviderInput>) {
    await this.write(async (manager) => {
      const provider = await this.requireProvider(manager, id);
      const metadata = this.normalizeMetadata(input.type ?? provider.type, {
        ...provider.metadata,
        ...input.metadata,
      });
      if (input.enabled === false) await this.assertUnused(manager, id);
      const defaults = await this.defaults(manager);
      if (
        defaultWebProviderKeys.some(
          (key) =>
            defaults[key] === id &&
            (!providerSupportsWebTool(
              input.type ?? provider.type,
              defaultWebProviderTools[key],
            ) ||
              (input.apiKey !== undefined && !input.apiKey.trim())),
        )
      )
        throw new ProviderError('MODEL_IN_USE', 409);
      if (
        input.type &&
        input.type !== provider.type &&
        (providerGroup(input.type) !== providerGroup(provider.type) ||
          isOcrProvider(input.type) ||
          isOcrProvider(provider.type))
      ) {
        await this.assertUnused(manager, id);
        if (await manager.countBy(ProviderModel, { providerId: id }))
          throw new ProviderError('PROVIDER_HAS_MODELS', 409);
      }
      await manager.save(Provider, {
        ...provider,
        ...input,
        metadata,
        ...(input.apiKey !== undefined ? { apiKey: input.apiKey || null } : {}),
      });
    });
    return this.getPublicProvider(id);
  }
  async deleteProvider(id: string) {
    await this.write(async (manager) => {
      await this.requireProvider(manager, id);
      await this.assertUnused(manager, id);
      await manager.softDelete(ProviderModel, { providerId: id });
      // Remove credentials even from the soft-deleted record.
      await manager.update(Provider, { id }, { apiKey: null });
      await manager.softDelete(Provider, { id });
    });
  }
  async createModel(providerId: string, input: ModelInput) {
    return this.write(async (manager) => {
      const provider = await this.requireProvider(manager, providerId);
      this.assertModelProvider(provider);
      if (!providerModelTypes(provider.type).includes(input.modelType))
        throw new ProviderError('INVALID_MODEL');
      const old = await manager.findOne(ProviderModel, {
        where: { providerId, id: input.id },
        withDeleted: true,
      });
      if (old && !old.deletedAt) throw new ProviderError('CONFLICT', 409);
      return manager.save(
        ProviderModel,
        manager.create(ProviderModel, {
          ...old,
          ...input,
          providerId,
          deletedAt: null,
        }),
      );
    });
  }
  async updateModel(
    providerId: string,
    id: string,
    input: Partial<ModelInput>,
  ) {
    return this.write(async (manager) => {
      const provider = await this.requireProvider(manager, providerId);
      this.assertModelProvider(provider);
      const model = await manager.findOneBy(ProviderModel, { providerId, id });
      if (!model) throw new ProviderError('NOT_FOUND', 404);
      if (
        !providerModelTypes(provider.type).includes(
          input.modelType ?? model.modelType,
        )
      )
        throw new ProviderError('INVALID_MODEL');
      const nextId = input.id ?? id;
      if (nextId !== id || input.enabled === false)
        await this.assertUnused(manager, providerId, id);
      const defaults = await this.defaults(manager);
      if (
        modelKeys.some(
          (key) =>
            defaults[key] === modelReference(providerId, id) &&
            !modelSupportsType({ ...model, ...input }, defaultModelTypes[key]),
        )
      )
        throw new ProviderError('MODEL_IN_USE', 409);
      if (nextId !== id) {
        const existing = await manager.findOne(ProviderModel, {
          where: { providerId, id: nextId },
          withDeleted: true,
        });
        if (existing && !existing.deletedAt)
          throw new ProviderError('CONFLICT', 409);
        await manager.softDelete(ProviderModel, { providerId, id });
      }
      return manager.save(
        ProviderModel,
        manager.create(ProviderModel, {
          ...model,
          ...input,
          id: nextId,
          deletedAt: null,
        }),
      );
    });
  }
  async deleteModel(providerId: string, id: string) {
    await this.write(async (manager) => {
      await this.requireProvider(manager, providerId);
      if (!(await manager.findOneBy(ProviderModel, { providerId, id })))
        throw new ProviderError('NOT_FOUND', 404);
      await this.assertUnused(manager, providerId, id);
      await manager.delete(ProviderModel, { providerId, id });
    });
  }
  getDefaults() {
    return this.defaults(this.database.manager);
  }
  async setDefaults(input: ModelDefaults) {
    return this.write(async (manager) => {
      for (const key of modelKeys) {
        const ref = input[key];
        if (!ref) continue;
        if (key === 'ocrModel' && isLocalOcrReference(ref)) continue;
        const slash = ref.indexOf('/');
        if (slash < 1) throw new ProviderError('INVALID_MODEL');
        const providerId = ref.slice(0, slash);
        const provider = await manager.findOneBy(Provider, {
          id: providerId,
          enabled: true,
        });
        const model = await manager.findOneBy(ProviderModel, {
          providerId,
          id: ref.slice(slash + 1),
          enabled: true,
        });
        if (
          !provider ||
          !providerModelTypes(provider.type).includes(defaultModelTypes[key]) ||
          !model ||
          !modelSupportsType(model, defaultModelTypes[key])
        )
          throw new ProviderError('INVALID_MODEL');
      }
      for (const key of defaultWebProviderKeys) {
        const id = input[key];
        if (!id) continue;
        const provider = await manager.findOne(Provider, {
          where: { id, enabled: true },
          select: { id: true, type: true, enabled: true, apiKey: true },
        });
        if (
          !provider ||
          !provider.apiKey?.trim() ||
          !providerSupportsWebTool(provider.type, defaultWebProviderTools[key])
        )
          throw new ProviderError('INVALID_TOOL_PROVIDER');
      }
      await manager.save(Setting, { id: settingsId, value: input });
      return input;
    });
  }
  async syncModels(providerId: string) {
    if (this.activeSyncs.has(providerId))
      throw new ProviderError('RATE_LIMITED', 429);
    this.activeSyncs.add(providerId);
    try {
      return await this.performSync(providerId);
    } finally {
      this.activeSyncs.delete(providerId);
    }
  }
  private async performSync(providerId: string) {
    const provider = await this.getProvider(providerId);
    this.assertModelProvider(provider);
    let discovered: unknown;
    try {
      discovered = {
        data: await this.createProviderInstance(provider).getModelList(),
      };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError('UPSTREAM_ERROR', 502);
    }
    const response = discoverySchema.safeParse(discovered);
    if (
      !response.success ||
      response.data.data.some(
        ({ id }) => !modelInputSchema.shape.id.safeParse(id).success,
      )
    )
      throw new ProviderError('UPSTREAM_ERROR', 502);
    const ids = [...new Set(response.data.data.map(({ id }) => id))];
    const discoveredModels = new Map(
      response.data.data.map((model) => [model.id, model]),
    );
    let catalog: unknown = {};
    let catalogAvailable = false;
    try {
      if (!isOcrProvider(provider.type)) {
        catalog = await this.requestJson(
          'https://models.dev/api.json',
          undefined,
          20_000_000,
        );
        catalogAvailable = catalogSchema.safeParse(catalog).success;
      }
    } catch {
      /* Discovery still succeeds when optional capability enrichment is unavailable. */
    }
    const lookupModel = catalogLookup(catalog);
    return this.write(async (manager) => {
      const current = await this.requireProvider(manager, providerId);
      if (current.updatedAt.getTime() !== provider.updatedAt.getTime())
        throw new ProviderError('CONFLICT', 409);
      const models = await manager.find(ProviderModel, {
        where: { providerId },
      });
      let added = 0;
      for (const id of ids) {
        // Preserve all manual edits on existing models; sync only their availability marker.
        if (models.some((model) => model.id === id)) continue;
        const input = modelInputSchema.parse({
          id,
          name: id,
          ...catalogFields(id, lookupModel(id)),
          ...(provider.type === 'xinference' ||
          isOcrProvider(provider.type) ||
          (isAlibabaProvider(provider.type) &&
            discoveredModels.get(id)?.modelType)
            ? discoveredModels.get(id)
            : {}),
          deprecated: false,
        });
        const old = await manager.findOne(ProviderModel, {
          where: { providerId, id },
          withDeleted: true,
        });
        await manager.save(
          ProviderModel,
          manager.create(ProviderModel, {
            ...old,
            ...input,
            providerId,
            deletedAt: null,
          }),
        );
        added++;
      }
      const available = new Set(ids);
      for (const model of models)
        await manager.update(
          ProviderModel,
          { providerId, id: model.id },
          { deprecated: !available.has(model.id) },
        );
      return {
        added,
        deprecated: models.filter((model) => !available.has(model.id)).length,
        total: ids.length,
        catalogAvailable,
      };
    });
  }
}
