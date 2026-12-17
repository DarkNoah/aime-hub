import type {
  BackgroundTask,
  TaskContext,
} from '@mastra/core/background-tasks';
import type { StorageThreadType } from '@mastra/core/memory';
import type { UIMessage } from 'ai';
import type { ChannelWebhookEvent } from '../../mastra/channels/webhook.js';
import type { SpeechEvent } from '@aime/shared/audio';
import type {
  ChatSettings,
  ChatUsage,
  RunInput,
  QueuedMessage,
  QueuedMessageDetail,
  UpdateQueuedMessage,
  ThreadStreamStatus,
  ThreadCommandOutput,
  ThreadCommandSession,
  ToolInteraction,
  ToolResponse,
} from '@aime/shared/threads';

export type IssueThreadObservation = {
  threadId: string;
  runId: string;
  status: ThreadStreamStatus;
  result: string;
  error: string | null;
  /** Present only for a server-originated operation such as a bot stopping its task. */
  actorThreadId?: string;
};

export type ChatSessionEvent =
  | { type: 'origin'; userId: string; settings: ChatSettings }
  | { type: 'speech'; event: SpeechEvent }
  | { type: 'commands' }
  | {
      type: 'goal';
      objective?: string;
      evaluating?: boolean;
      waitingForUser?: boolean;
    }
  | { type: 'message'; message: UIMessage; active: boolean }
  | {
      type: 'reconcile';
      persistedInputIds?: string[];
      messages: UIMessage[];
      removedMessageIds: string[];
    }
  | { type: 'status'; status: ThreadStreamStatus; runId: string }
  | { type: 'queue'; count: number; messages?: QueuedMessage[] }
  | { type: 'usage'; usage: ChatUsage }
  | {
      type: 'interaction';
      interaction: ToolInteraction;
      settings: ChatSettings;
    }
  | { type: 'error'; error: unknown; runId?: string };

export type ChatSessionContext = {
  actorId?: string;
  thread: StorageThreadType;
  settings: ChatSettings;
  onEvent: (event: ChatSessionEvent) => void;
};

/** Mastra owns input scheduling. This interface only submits and observes it. */
export interface ChatSession {
  speech?: { readonly active: boolean; stop(): void };
  commands?: {
    list(): ThreadCommandSession[];
    subscribeOutput(
      id: number | string,
      send: (frame: ThreadCommandOutput | null) => void,
    ): () => void;
    cleanup(sessionId: number): Promise<void>;
  };
  send(input: RunInput, webhook?: ChannelWebhookEvent): Promise<void>;
  generateTitle(input: RunInput): Promise<string | undefined>;
  compact(): Promise<{ observed: boolean }>;
  clearGoal(): Promise<void>;
  respond(
    interaction: ToolInteraction,
    response: ToolResponse,
    settings: ChatSettings,
  ): Promise<void>;
  suspendedInteractions?(runId: string | null): Promise<ToolInteraction[]>;
  recoverTask?(
    task: BackgroundTask,
    settings: ChatSettings,
    userId: string,
  ): Promise<TaskContext>;
  retry(settings: ChatSettings, actorId?: string): Promise<void>;
  abort(): void;
  clearQueue(): void;
  getQueued(id: string): QueuedMessageDetail;
  updateQueued(id: string, patch: UpdateQueuedMessage): Promise<void>;
  moveQueued(id: string, beforeId: string | null): Promise<void>;
  cancelQueued(id: string): void;
  close(): Promise<void>;
}
