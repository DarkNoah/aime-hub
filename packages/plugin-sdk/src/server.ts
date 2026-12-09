import type { DataSource, EntitySchema, MigrationInterface } from 'typeorm';
import type { Hono } from 'hono';
import type { BaseAgent } from '@aime/shared/agents';
import type { MastraModelConfig } from '@mastra/core/llm';
import type { PluginTool } from './tools.js';
export { PluginTool } from './tools.js';
import type { PluginConfig, PluginManifest } from './index.js';
import type { PluginNotificationInput } from '@aime/shared/notifications';

export interface PluginNotifications {
  publish(input: PluginNotificationInput): Promise<void>;
}

export type PluginHttpEnv = { Variables: { userId: string; isAdmin: boolean } };
export interface PluginWebFetchResult {
  content: string;
  url: string;
  title?: string;
  provider: string;
  fallback: boolean;
  truncated?: boolean;
  ok: boolean;
}
/** Complete article reader (browser first, no tool truncation) and guarded HTTP transport. */
export interface PluginWebServices {
  fetchContent(url: string, signal: AbortSignal): Promise<PluginWebFetchResult>;
  request(
    url: string,
    options: {
      signal: AbortSignal;
      maxBytes?: number;
      headers?: Record<string, string>;
    },
  ): Promise<{
    url: string;
    status: number;
    headers: Record<string, string>;
    body: Uint8Array;
  }>;
}
export interface PluginRuntimeContext {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly nodeVersion: string;
  readonly paths: {
    readonly applicationRoot: string;
    readonly workspaceRoot: string;
    /** Installed source/assets, separate from persistent plugin data. */
    readonly pluginRoot: string;
    readonly pluginWorkspace: string | null;
  };
  /** Lazily creates the declared workspace. Throws if workspace was not declared. */
  ensureWorkspace(): Promise<string>;
}
export interface PluginContext {
  readonly id: string;
  readonly runtime: PluginRuntimeContext;
  /** Shared, initialized host connection. Do not initialize or destroy it. */
  readonly database: DataSource;
  /** Server-only authenticated encryption, isolated by plugin and record. */
  readonly secrets?: {
    seal(value: string, context: string): string;
    open(value: string, context: string): string;
  };
  readonly web?: PluginWebServices;
  /** Server-only resolution of an explicitly selected, enabled text model. */
  readonly resolveTextModel?: (
    reference: string,
  ) => Promise<MastraModelConfig | null>;
  /** Host delivery scoped to this plugin; recipients still require an active account/session. */
  readonly notifications?: PluginNotifications;
  /** Submit a deduplicated user turn to an existing, accessible chat. */
  readonly triggerThread?: (
    userId: string,
    threadId: string,
    messageId: string,
    prompt: string,
  ) => Promise<void>;
  /** Checks persisted state and local readiness. Not available until onEnable completes. */
  assertEnabled(userId?: string): Promise<void>;
}
export interface PluginServer {
  /** Mounted at /api/plugins/{id}; session, origin and enabled guards belong to the host. */
  api?: Hono<PluginHttpEnv>;
  /** POST /api/plugins/{id}/webhooks/{endpoint}. Authenticate the request and
   * check assertEnabled(owner) before acting on behalf of its owner. */
  webhook?: (endpoint: string, request: Request) => Promise<Response>;
  /** IDs must start with plugin:{id}:. Model null inherits host model settings. */
  agents?: BaseAgent[];
  /** PluginTool subclasses; IDs start with plugin_{id with hyphens replaced by underscores}_. */
  tools?: PluginTool[];
  /** Starts this process's resources on activation/restart. Must be retry-safe. */
  onEnable?: (context: PluginLifecycleContext) => void | Promise<void>;
  /** Stops and drains resources, including partial onEnable failures. Must be retry-safe. */
  onDisable?: (context: PluginLifecycleContext) => void | Promise<void>;
  /** Final process cleanup, after onDisable (even if it fails). Setup must be side-effect free. */
  dispose?: () => Promise<void>;
}
export interface PluginLifecycleContext {
  /** Validated activation snapshot. onDisable receives the same values as its onEnable. */
  readonly config: PluginConfig;
}
export interface PluginDatabase {
  entities: EntitySchema[];
  /** Names are stable identities. Never edit an already released migration. */
  migrations: (new () => MigrationInterface)[];
}
export interface InstalledPlugin {
  manifest: PluginManifest;
  database: PluginDatabase;
  createServer(context: PluginContext): PluginServer;
}
