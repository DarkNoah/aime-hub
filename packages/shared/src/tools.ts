import { z } from 'zod';
import type { JSONSchema7 } from 'ai';

// Runtime registrations own the catalog; only tools with extra settings need a schema here.
export const toolIdSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,99}$/);
// Existing Agent versions may still store former tool IDs.
export const legacyToolIds: Record<string, string> = {
  read_file: 'view_file',
  transcriptions: 'transcribe',
};
export const normalizeToolId = (id: string) =>
  Object.keys(legacyToolIds).find((current) => legacyToolIds[current] === id) ??
  id;
export const enabledToolConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
});
export const webSearchConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  providerId: z.string().min(1).max(128).nullable().default(null),
  numResults: z.number().int().min(1).max(20).default(10),
  timeoutMs: z.number().int().min(1000).max(60000).default(15000),
});
export const webFetchConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  providerId: z.string().min(1).max(128).nullable().default(null),
  timeoutMs: z.number().int().min(1000).max(60000).default(20000),
  maxChars: z.number().int().min(1000).max(200000).default(50000),
});
export const imageGenConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  model: z
    .string()
    .trim()
    .min(3)
    .max(512)
    .refine((value) => value.indexOf('/') > 0 && !value.endsWith('/'))
    .nullable()
    .default(null),
  timeoutMs: z.number().int().min(1000).max(600000).default(180000),
});
export const videoGenConfigSchema = imageGenConfigSchema.extend({
  enabled: z.boolean().default(false),
  timeoutMs: z.number().int().min(1000).max(3600000).default(1800000),
});
export const speechConfigSchema = imageGenConfigSchema
  .omit({ timeoutMs: true })
  // Accept persisted legacy settings, but never expose or apply their timeout.
  .extend({ timeoutMs: z.unknown().optional() })
  .transform(({ enabled, model }) => ({ enabled, model }));
export const transcriptionsConfigSchema = imageGenConfigSchema.extend({
  timeoutMs: z.number().int().min(1000).max(600000).default(300000),
});
export const readFileConfigSchema = imageGenConfigSchema.extend({
  timeoutMs: z.number().int().min(1000).max(600000).default(600000),
});
export const extractConfigSchema = readFileConfigSchema.extend({
  mode: z.enum(['fast', 'accurate']).default('accurate'),
});
export const toolConfigSchemas = {
  web_search: webSearchConfigSchema,
  web_fetch: webFetchConfigSchema,
  image_gen: imageGenConfigSchema,
  video_gen: videoGenConfigSchema,
  speech: speechConfigSchema,
  transcriptions: transcriptionsConfigSchema,
  read_file: readFileConfigSchema,
  extract: extractConfigSchema,
};
export type ConfigurableToolId = keyof typeof toolConfigSchemas;
export const toolIds = Object.keys(toolConfigSchemas) as ConfigurableToolId[];
export type ToolId = z.infer<typeof toolIdSchema>;
export type WebSearchConfig = z.infer<typeof webSearchConfigSchema>;
export type WebFetchConfig = z.infer<typeof webFetchConfigSchema>;
export type VideoGenConfig = z.infer<typeof videoGenConfigSchema>;
export type ImageGenConfig = z.infer<typeof imageGenConfigSchema>;
export type SpeechConfig = z.infer<typeof speechConfigSchema>;
export type TranscriptionsConfig = z.infer<typeof transcriptionsConfigSchema>;
export type ReadFileConfig = z.infer<typeof readFileConfigSchema>;
export type ExtractConfig = z.infer<typeof extractConfigSchema>;
export type ToolConfig = { description: string } & (
  | { id: 'web_search'; kind: 'web_search'; config: WebSearchConfig }
  | { id: 'web_fetch'; kind: 'web_fetch'; config: WebFetchConfig }
  | { id: 'video_gen'; kind: 'video_gen'; config: VideoGenConfig }
  | { id: 'image_gen'; kind: 'image_gen'; config: ImageGenConfig }
  | { id: 'speech'; kind: 'speech'; config: SpeechConfig }
  | {
      id: 'transcriptions';
      kind: 'transcriptions';
      config: TranscriptionsConfig;
    }
  | { id: 'read_file'; kind: 'read_file'; config: ReadFileConfig }
  | { id: 'extract'; kind: 'extract'; config: ExtractConfig }
  | {
      id: string;
      kind: 'builtin';
      config: z.infer<typeof enabledToolConfigSchema>;
    }
);
export const defaultWebSearchConfig = webSearchConfigSchema.parse({});
export const defaultWebFetchConfig = webFetchConfigSchema.parse({});
export const defaultVideoGenConfig = videoGenConfigSchema.parse({});
export const defaultImageGenConfig = imageGenConfigSchema.parse({});
export const defaultSpeechConfig = speechConfigSchema.parse({});
export const defaultTranscriptionsConfig = transcriptionsConfigSchema.parse({});
export const defaultReadFileConfig = readFileConfigSchema.parse({});
export const defaultExtractConfig = extractConfigSchema.parse({});

export type ToolInputSchema = JSONSchema7;

export type ToolTestDefinition = {
  inputSchema: ToolInputSchema;
  requiresChat: boolean;
};

export type ToolTestResult = {
  ok: boolean;
  durationMs: number;
  output: unknown;
};
