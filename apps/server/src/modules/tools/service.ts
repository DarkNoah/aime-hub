import { createProviderInstance } from '../../mastra/providers/registry.js';
import {
  defaultLocalOcrReference,
  localOcrModel,
} from '../../mastra/providers/local-ocr.js';
import type { ResolveIssues } from '../../mastra/tools/issue.js';
import type { McpService } from '../mcp/service.js';
import {
  isNonInteractiveTool,
  NON_INTERACTIVE_TOOLS_CONTEXT,
} from './non-interactive.js';
import type { KnowledgeService } from '../knowledge/service.js';
import type { AudioService } from '../audio/service.js';
import type { ResolveAutomations } from '../../mastra/tools/automations.js';
import { enabledToolConfigSchema, legacyToolIds } from '@aime/shared/tools';
import type { PluginService } from '../plugins/service.js';
import type { DataSource } from 'typeorm';
import { Setting } from '@aime/db';
import type { ToolId, ToolConfig } from '@aime/shared/tools';
import {
  providerModelTypes,
  modelSupportsType,
  providerSupportsWebTool,
} from '@aime/shared/providers';
import {
  ReadFileError,
  type ResolvedOcrModel,
} from '../../mastra/tools/read_file.js';
import type { ToolsInput } from '@mastra/core/agent';
import type { AssetService } from '../assets/service.js';
import type { ProviderService } from '../providers/service.js';
import type { ResolvedExtractionModel } from '../../mastra/tools/extract.js';
import { ExtractionError } from './extract/source.js';
import { ProviderError } from '../providers/network.js';
import {
  SpeechGenerationError,
  type ResolvedSpeechModel,
} from '../../mastra/tools/speech.js';
import {
  createImageGenTool,
  ImageGenerationError,
  type ResolvedImageModel,
} from '../../mastra/tools/image_gen.js';
import { isValidationError } from '@mastra/core/tools';
import { RequestContext } from '@mastra/core/request-context';
import type { Workspace } from '@mastra/core/workspace';
import { describeToolTest, executeToolTest } from './tool-test.js';
import type { EnvironmentVariableService } from '../environment-variables/service.js';
import { readerProxy } from '../../mastra/web/reader-proxy.js';
import { requestWebResource } from '../../mastra/web/request.js';
import {
  getTools,
  parseToolConfig,
  registeredToolIds,
  toToolsInput,
  type RegisteredToolId,
  type ToolDependencies,
  type ToolDefaultConfigs,
  type ToolRegistryOptions,
} from './registry.js';
export {
  buildTools,
  getTools,
  registeredToolIds,
  toToolsInput,
  type RegisteredTool,
  type RegisteredToolId,
  type ToolDependencies,
  type ToolDefaultConfigs,
  type ToolRegistryOptions,
} from './registry.js';

export class ToolService {
  constructor(
    private readonly database: DataSource,
    private readonly providers: Pick<
      ProviderService,
      'getProvider' | 'getDefaults' | 'getModel' | 'getProviderInstance'
    >,
    private readonly assets?: Pick<AssetService, 'record'>,
    private readonly mcp?: {
      getTools(userId?: string): Promise<ToolsInput>;
      getNamespaces?: McpService['getNamespaces'];
      authorizations?: McpService['authorizations'];
    },
    private readonly plugins?: PluginService,
    private readonly knowledge?: KnowledgeService,
    private readonly automations?: ResolveAutomations,
    private readonly audio?: AudioService,
    private readonly issues?: ResolveIssues,
    private readonly environmentVariables?: Pick<
      EnvironmentVariableService,
      'getEnv'
    >,
    private readonly createTestWorkspace?: (
      userId: string,
    ) => Promise<Workspace>,
  ) {}

  async get(id: ToolId): Promise<ToolConfig> {
    if (this.plugins?.ownsTool(id))
      return (await this.plugins.toolConfigs()).find((tool) => tool.id === id)!;
    this.requireTool(id);
    return parseToolConfig(id, (await this.loadConfig(id)) ?? {});
  }

  private async loadConfig(id: ToolId) {
    const settings = this.database.getRepository(Setting);
    const row = await settings.findOneBy({ id: `tool:${id}` });
    // Preserve model, timeout and enabled state when a tool is renamed.
    const legacy =
      !row && legacyToolIds[id]
        ? await settings.findOneBy({ id: `tool:${legacyToolIds[id]}` })
        : undefined;
    return (row ?? legacy)?.value;
  }

  async list(): Promise<ToolConfig[]> {
    const [builtins, plugins] = await Promise.all([
      Promise.all(registeredToolIds.map((id) => this.get(id))),
      this.plugins?.toolConfigs() ?? [],
    ]);
    return [...builtins, ...plugins];
  }

  async update(id: ToolId, input: unknown): Promise<ToolConfig> {
    if (this.plugins?.ownsTool(id)) {
      const config = enabledToolConfigSchema.parse(input);
      await this.database
        .getRepository(Setting)
        .upsert({ id: `tool:${id}`, value: config }, ['id']);
      return this.get(id);
    }
    this.requireTool(id);
    const tool = parseToolConfig(id, input);
    const { config } = tool;
    if (tool.kind === 'extract') {
      if (tool.config.enabled && tool.config.model) {
        try {
          await this.extractionModel(tool.config.model);
        } catch {
          throw new ProviderError('INVALID_EXTRACTION_MODEL');
        }
      }
    } else if (tool.kind === 'image_gen') {
      if (tool.config.enabled && tool.config.model) {
        try {
          await this.imageModel(tool.config.model);
        } catch {
          throw new ProviderError('INVALID_IMAGE_MODEL');
        }
      }
    } else if (tool.kind === 'video_gen') {
      if (tool.config.enabled && tool.config.model) {
        try {
          await this.videoModel(tool.config.model);
        } catch {
          throw new ProviderError('INVALID_VIDEO_MODEL');
        }
      }
    } else if (tool.kind === 'speech') {
      if (tool.config.enabled && tool.config.model) {
        try {
          await this.speechModel(tool.config.model);
        } catch {
          throw new ProviderError('INVALID_SPEECH_MODEL');
        }
      }
    } else if (tool.kind === 'transcriptions') {
      if (tool.config.enabled && tool.config.model) {
        try {
          const model = await this.providers.getModel(tool.config.model);
          if (!model.enabled || !modelSupportsType(model, 'asr'))
            throw new Error('Invalid ASR model');
          const provider = await this.providers.getProviderInstance(
            model.providerId,
          );
          provider.transcriptionModel(model.id);
        } catch {
          throw new ProviderError('INVALID_TRANSCRIPTION_MODEL');
        }
      }
    } else if (tool.kind === 'read_file') {
      if (tool.config.enabled && tool.config.model) {
        try {
          await this.ocrModel(tool.config.model);
        } catch {
          throw new ProviderError('INVALID_OCR_MODEL');
        }
      }
    } else if (
      tool.kind !== 'builtin' &&
      tool.config.enabled &&
      tool.config.providerId
    )
      await this.configuredProvider(tool.config.providerId, tool.kind);
    await this.database
      .getRepository(Setting)
      .upsert({ id: `tool:${id}`, value: config }, ['id']);
    return tool;
  }

  async setEnabled(id: ToolId, enabled: boolean): Promise<ToolConfig> {
    const current = await this.get(id);
    return this.update(id, { ...current.config, enabled });
  }

  private requireTool(id: string) {
    if (!registeredToolIds.includes(id))
      throw new ProviderError('NOT_FOUND', 404);
  }

  private async resolveTestTool(
    id: string,
    userId: string,
    signal?: AbortSignal,
  ) {
    if (!this.plugins?.ownsTool(id)) this.requireTool(id);
    const requestContext = new RequestContext();
    requestContext.set('userId', userId);
    const [tool] = await this.getTools(
      {},
      { context: { requestContext, abortSignal: signal } },
      {
        ids: [id],
        includeRuntimeTools: false,
      },
    );
    if (!tool || tool.id !== id)
      throw new ProviderError('TOOL_UNAVAILABLE', 409);
    return { tool, requestContext };
  }

  async testDefinition(id: string, userId: string, signal?: AbortSignal) {
    const { tool } = await this.resolveTestTool(id, userId, signal);
    return describeToolTest(tool);
  }

  async runTest(
    id: string,
    input: Record<string, unknown>,
    userId: string,
    signal?: AbortSignal,
  ) {
    const { tool, requestContext } = await this.resolveTestTool(
      id,
      userId,
      signal,
    );
    return executeToolTest(tool, input, requestContext, signal, () =>
      this.createTestWorkspace?.(userId),
    );
  }

  async generateImage(prompt: string, signal?: AbortSignal): Promise<Buffer> {
    const tool = await this.get('image_gen');
    if (tool.kind !== 'image_gen' || !tool.config.enabled)
      throw new ProviderError('IMAGE_TOOL_DISABLED', 409);
    const generator = createImageGenTool(tool.config, {
      resolveModel: (reference) => this.imageModel(reference),
    });
    const result = await generator.execute!(
      { prompt },
      { abortSignal: signal },
    );
    signal?.throwIfAborted();
    if (result && !isValidationError(result)) {
      const image = result.content.find((part) => part.type === 'image');
      if (result.ok && image) return Buffer.from(image.data, 'base64');
      throw new ImageGenerationError(
        result.content.find((part) => part.type === 'text')?.text,
      );
    }
    throw new ImageGenerationError('Image generation failed.');
  }

  private async videoModel(selected: string | null) {
    const reference =
      selected ?? (await this.providers.getDefaults()).videoModel;
    if (!reference) throw new ProviderError('INVALID_VIDEO_MODEL');
    const model = await this.providers.getModel(reference);
    if (!model.enabled || !modelSupportsType(model, 'video'))
      throw new ProviderError('INVALID_VIDEO_MODEL');
    const provider = await this.providers.getProviderInstance(model.providerId);
    return { reference, model: provider.videoModel(model.id) };
  }

  private async imageModel(
    selected: string | null,
  ): Promise<ResolvedImageModel> {
    const reference =
      selected ?? (await this.providers.getDefaults()).imageModel;
    if (!reference)
      throw new ImageGenerationError(
        'Image generation model is not configured. Select a model in tool settings or set the default image generation model.',
      );
    try {
      const slash = reference.indexOf('/');
      if (slash < 1 || slash === reference.length - 1)
        throw new Error('Invalid model reference');
      const [model, provider] = await Promise.all([
        this.providers.getModel(reference),
        this.providers.getProviderInstance(reference.slice(0, slash)),
      ]);
      if (!model.enabled || !model.modalitiesOutput.includes('image'))
        throw new Error('Invalid image model');
      return {
        reference,
        model: provider.imageModel(reference.slice(slash + 1)),
      };
    } catch {
      throw new ImageGenerationError(
        'The image generation model is unavailable. Select an enabled model with image output in tool settings or update the default image generation model.',
      );
    }
  }

  private async extractionModel(
    selected: string | null,
  ): Promise<ResolvedExtractionModel> {
    const reference =
      selected ?? (await this.providers.getDefaults()).defaultModel;
    if (!reference)
      throw new ExtractionError(
        '请在抽取工具设置或系统默认模型中配置语言模型。',
      );
    try {
      const model = await this.providers.getModel(reference);
      if (!model.enabled || !modelSupportsType(model, 'language'))
        throw new Error('Invalid language model');
      const provider = await this.providers.getProviderInstance(
        model.providerId,
      );
      return {
        reference,
        model: provider.languageModel(
          model.id,
        ) as ResolvedExtractionModel['model'],
        modalitiesInput: model.modalitiesInput,
      };
    } catch {
      throw new ExtractionError(
        '抽取模型不可用，请选择已启用的语言模型。图片内容需要视觉模型或 OCR。',
      );
    }
  }

  private async fileInputModel(selected: string | null) {
    const reference =
      selected ?? (await this.providers.getDefaults()).defaultModel;
    if (!reference) return null;
    const model = await this.providers.getModel(reference);
    return model.enabled && modelSupportsType(model, 'language')
      ? { reference, modalitiesInput: model.modalitiesInput }
      : null;
  }

  private async configuredProvider(
    id: string,
    tool: 'web_search' | 'web_fetch',
  ) {
    const provider = await this.providers.getProvider(id);
    if (
      !providerSupportsWebTool(provider.type, tool) ||
      !provider.enabled ||
      !provider.apiKey?.trim()
    )
      throw new ProviderError('INVALID_TOOL_PROVIDER');
    return { ...provider, apiKey: provider.apiKey! };
  }

  private async ocrModel(selected: string | null): Promise<ResolvedOcrModel> {
    const reference =
      selected ??
      (await this.providers.getDefaults()).ocrModel ??
      defaultLocalOcrReference;
    const local = localOcrModel(reference);
    if (local) return { reference, model: local };
    try {
      const model = await this.providers.getModel(reference);
      if (!model.enabled || !modelSupportsType(model, 'ocr'))
        throw new Error('Invalid OCR model');
      const provider = await this.providers.getProviderInstance(
        model.providerId,
      );
      if (!providerModelTypes(provider.type).includes('ocr'))
        throw new Error('Invalid OCR provider');
      return { reference, model: provider.ocrModel(model.id) };
    } catch {
      throw new ReadFileError(
        'OCR_UNAVAILABLE',
        'The OCR model is unavailable. Select an enabled OCR model in read_file tool settings or update the default OCR model.',
      );
    }
  }

  private async speechModel(
    selected: string | null,
  ): Promise<ResolvedSpeechModel> {
    const reference =
      selected ?? (await this.providers.getDefaults()).speechModel;
    if (!reference)
      throw new SpeechGenerationError(
        'Speech model is not configured. Select a model in speech tool settings or set the default speech model.',
      );
    try {
      const slash = reference.indexOf('/');
      if (slash < 1 || slash === reference.length - 1)
        throw new Error('Invalid model reference');
      const [model, provider] = await Promise.all([
        this.providers.getModel(reference),
        this.providers.getProviderInstance(reference.slice(0, slash)),
      ]);
      if (!model.enabled || !modelSupportsType(model, 'speech'))
        throw new Error('Invalid speech model');
      return {
        reference,
        model: provider.speechModel(reference.slice(slash + 1), {
          modelName: model.name,
          metadata: model.metadata,
        }),
      };
    } catch {
      throw new SpeechGenerationError(
        'The speech model is unavailable. Select an enabled speech model in tool settings or update the default speech model.',
      );
    }
  }

  private async searchProvider(selected: string | null, timeoutMs: number) {
    const id =
      selected ?? (await this.providers.getDefaults()).webSearchProviderId;
    if (!id) throw new ProviderError('INVALID_TOOL_PROVIDER');
    const provider = await this.configuredProvider(id, 'web_search');
    return createProviderInstance({ ...provider, timeoutMs });
  }

  private async fetchProvider(
    selected: string | null,
    timeoutMs: number,
    context?: RequestContext,
  ) {
    const id =
      selected ?? (await this.providers.getDefaults()).webFetchProviderId;
    if (!id) throw new ProviderError('INVALID_TOOL_PROVIDER');
    const provider = await this.configuredProvider(id, 'web_fetch');
    if (provider.type === 'jina-ai' && this.environmentVariables) {
      const actor = context?.get('userId');
      const project = context?.get('projectId');
      const env = await this.environmentVariables.getEnv(
        typeof actor === 'string' &&
          actor !== 'system' &&
          !project &&
          !context?.get('systemEnvironment')
          ? actor
          : undefined,
        typeof project === 'string' ? project : undefined,
      );
      const proxy = readerProxy(provider.baseUrl, env);
      if (proxy)
        return createProviderInstance(
          { ...provider, timeoutMs },
          {
            requestResource: (url, options) =>
              requestWebResource(url, options, proxy),
          },
        );
    }
    return createProviderInstance({ ...provider, timeoutMs });
  }

  /** Bind application services to the shared array-returning registry. */
  async getTools(
    config: ToolDefaultConfigs = {},
    dependencies: Pick<ToolDependencies, 'agentId' | 'context'> = {},
    options: ToolRegistryOptions = {},
  ) {
    return getTools(
      config,
      {
        ...dependencies,
        audio: this.audio,
        automations: this.automations,
        issues: this.issues,
        knowledgeSearch: this.knowledge?.searchContext.bind(this.knowledge),
        knowledge: this.knowledge,
        pluginTools: (defaults, dependencies, options) =>
          this.plugins?.tools(defaults, dependencies, options) ??
          Promise.resolve({}),
        ownsPluginTool: (id) => this.plugins?.ownsTool(id) ?? false,
        mcpTools: (userId) => this.mcp?.getTools(userId) ?? Promise.resolve({}),
        mcpAuthorization: this.mcp?.authorizations
          ? { authorizations: this.mcp.authorizations.bind(this.mcp) }
          : undefined,
        loadConfig: (id) => this.loadConfig(id),
        searchProvider: (id, timeoutMs) => this.searchProvider(id, timeoutMs),
        fetchProvider: this.fetchProvider.bind(this),
        imageModel: (reference) => this.imageModel(reference),
        videoModel: (reference) => this.videoModel(reference),
        speechModel: (reference) => this.speechModel(reference),
        ocrModel: (reference) => this.ocrModel(reference),
        fileInputModel: (reference) => this.fileInputModel(reference),
        extractionModel: (reference) => this.extractionModel(reference),
        recordAsset: this.assets
          ? (input) => this.assets!.record(input)
          : undefined,
      },
      options,
    );
  }

  getMcpNamespaces(context: RequestContext, disabledTools: readonly string[]) {
    const actor = context.get('userId');
    const disabled = new Set(disabledTools);
    const nonInteractive = context.get(NON_INTERACTIVE_TOOLS_CONTEXT);
    return (
      this.mcp?.getNamespaces?.(
        typeof actor === 'string' ? actor : undefined,
        (tool) =>
          !disabled.has(tool.id) &&
          (!nonInteractive || isNonInteractiveTool(tool)),
      ) ?? Promise.resolve([])
    );
  }

  /** Mastra adapter. Deferred tools are discovered inside exec at invocation time. */
  async buildTools(
    ids?: readonly RegisteredToolId[],
    defaults: ToolDefaultConfigs = {},
    disabledTools: readonly string[] = [],
  ): Promise<ToolsInput> {
    return toToolsInput(
      await this.getTools(
        defaults,
        {},
        {
          ids,
          disabledTools,
          includeRuntimeTools: false,
        },
      ),
    );
  }
}
