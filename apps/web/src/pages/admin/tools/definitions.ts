import type { ModelType } from '@aime/shared/providers';
import type { ConfigurableToolId, ToolConfig } from '@aime/shared/tools';
import type { TranslationKey } from '@/i18n/config';

type ToolDefinition = {
  title: TranslationKey;
  description: TranslationKey;
  configure: TranslationKey;
  enable: TranslationKey;
  provider: TranslationKey;
  providerHint: TranslationKey;
  invalidProvider: TranslationKey;
  missingProvider: TranslationKey;
  fallbackHint: TranslationKey;
  localLabel: TranslationKey;
};

export type ModelToolConfig = Extract<
  ToolConfig,
  { config: { model: string | null } }
>;

export function isModelTool(tool: ToolConfig): tool is ModelToolConfig {
  return 'model' in tool.config;
}

type ModelToolDefinition = Pick<
  ToolDefinition,
  'title' | 'description' | 'configure' | 'enable' | 'providerHint'
> & {
  modelType: ModelType;
  model: TranslationKey;
  defaultModel: TranslationKey;
  modelHint: TranslationKey;
  invalidModel: TranslationKey;
};

export const toolDefinitions = {
  extract: {
    title: 'tools.extract',
    description: 'tools.extractDescription',
    configure: 'tools.configureExtract',
    enable: 'tools.enableExtract',
    modelType: 'language',
    model: 'tools.extractModel',
    defaultModel: 'tools.defaultExtractModel',
    modelHint: 'tools.extractModelHint',
    providerHint: 'tools.extractProviderHint',
    invalidModel: 'tools.invalidExtractModel',
  },
  read_file: {
    title: 'tools.viewFile',
    description: 'tools.viewFileDescription',
    configure: 'tools.configureViewFile',
    enable: 'tools.enableViewFile',
    modelType: 'ocr',
    model: 'tools.ocrModel',
    defaultModel: 'tools.selectOcrModel',
    modelHint: 'tools.ocrModelHint',
    providerHint: 'tools.ocrProviderHint',
    invalidModel: 'tools.invalidOcrModel',
  },
  video_gen: {
    title: 'tools.videoGen',
    description: 'tools.videoDescription',
    configure: 'tools.configureVideo',
    enable: 'tools.enableVideo',
    modelType: 'video',
    model: 'defaults.videoModel',
    defaultModel: 'tools.defaultVideoModel',
    modelHint: 'tools.videoModelHint',
    providerHint: 'tools.videoProviderHint',
    invalidModel: 'tools.invalidVideoModel',
  },
  image_gen: {
    title: 'tools.imageGen',
    description: 'tools.imageDescription',
    configure: 'tools.configureImage',
    enable: 'tools.enableImage',
    modelType: 'image',
    model: 'defaults.imageModel',
    defaultModel: 'tools.defaultImageModel',
    modelHint: 'tools.imageModelHint',
    providerHint: 'tools.imageProviderHint',
    invalidModel: 'tools.invalidImageModel',
  },
  transcriptions: {
    title: 'tools.transcriptions',
    description: 'tools.transcriptionsDescription',
    configure: 'tools.configureTranscriptions',
    enable: 'tools.enableTranscriptions',
    modelType: 'asr',
    model: 'defaults.asrModel',
    defaultModel: 'tools.defaultTranscriptionsModel',
    modelHint: 'tools.transcriptionsModelHint',
    providerHint: 'tools.transcriptionsProviderHint',
    invalidModel: 'tools.invalidTranscriptionsModel',
  },
  speech: {
    title: 'tools.speech',
    description: 'tools.speechDescription',
    configure: 'tools.configureSpeech',
    enable: 'tools.enableSpeech',
    modelType: 'speech',
    model: 'defaults.speechModel',
    defaultModel: 'tools.defaultSpeechModel',
    modelHint: 'tools.speechModelHint',
    providerHint: 'tools.speechProviderHint',
    invalidModel: 'tools.invalidSpeechModel',
  },
  web_search: {
    title: 'tools.webSearch',
    description: 'tools.searchDescription',
    configure: 'tools.configure',
    enable: 'tools.enable',
    provider: 'tools.provider',
    providerHint: 'tools.providerHint',
    invalidProvider: 'tools.invalidProvider',
    missingProvider: 'tools.missingProvider',
    fallbackHint: 'tools.fallbackHint',
    localLabel: 'tools.defaultWebProvider',
  },
  web_fetch: {
    title: 'tools.webFetch',
    description: 'tools.fetchDescription',
    configure: 'tools.configureFetch',
    enable: 'tools.enableFetch',
    provider: 'tools.fetchProvider',
    providerHint: 'tools.fetchProviderHint',
    invalidProvider: 'tools.invalidFetchProvider',
    missingProvider: 'tools.missingFetchProvider',
    fallbackHint: 'tools.fetchFallbackHint',
    localLabel: 'tools.defaultWebProvider',
  },
} satisfies Record<
  Exclude<ConfigurableToolId, ModelToolConfig['kind']>,
  ToolDefinition
> &
  Record<ModelToolConfig['kind'], ModelToolDefinition>;
