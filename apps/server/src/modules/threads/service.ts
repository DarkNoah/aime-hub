import { isDeepStrictEqual } from 'node:util';
import { drainChatBackgroundTasks } from '../../mastra/background-task-storage.js';
import type { BackgroundTask } from '@mastra/core/background-tasks';
import {
  restartThreadTasks,
  saveRecoveredTaskResult,
} from './recovered-task.js';
import {
  ThreadRestartRecovery,
  restartCandidates,
  recoverOtherTasks,
  recoverableThread,
  unfinishedTurn,
  type ThreadOwnership,
  type RecoveryManager,
} from './restart-recovery.js';
import type { SpeechEvent } from '@aime/shared/audio';
import type { ChannelWebhookEvent } from '../../mastra/channels/webhook.js';
import {
  groupChatThreadBinding,
  groupChatResourceId,
  type GroupChatThreadBinding,
} from '../group-chats/metadata.js';
import { nanoid } from 'nanoid';
import {
  emptyBrowserState,
  type BrowserAction,
  type BrowserEvent,
  type BrowserState,
  type BrowserSummary,
} from '@aime/shared/browser';
import type { ThreadBrowsers } from './browser/registry.js';
import type {
  ChatSession,
  ChatSessionContext,
  ChatSessionEvent,
  IssueThreadObservation,
} from './session.js';
import { findToolCall, summarizeMessageTools } from './turn-projection.js';
import { toolDisplay } from '../tools/display.js';
import { threadMessages } from './message-conversion.js';
import type {
  ChatTurnDetail,
  ChatTurnPage,
  ChatTurnSnapshot,
  ChatToolDetail,
} from '@aime/shared/chat-turns';
import {
  activeTurnState,
  groupTurns,
  summarizeTurn,
  type TurnProjectionOptions,
  type ChatTurn,
} from './turns.js';
import {
  projectUserMedia,
  readThreadMedia,
  type ThreadMediaLocator,
} from './overview-media.js';
import {
  readTurnPage,
  readTurnDetail,
  TURN_PAGE_SIZE,
} from './turn-history.js';
import type { Memory } from '@mastra/memory';
import type { StorageThreadType } from '@mastra/core/memory';
import type { WorkspaceFilesystem } from '@mastra/core/workspace';
import type { FileScope } from '@aime/shared/files';
import type { UIMessage } from 'ai';
import {
  canContinueThread,
  mergeThreadMessages,
  threadMessageSourceIds,
} from '@aime/shared/thread-messages';
import type {
  AskUserAnswer,
  ChatSettings,
  CreateThreadInput,
  ThreadResultReceipt,
  QueuedMessage,
  UpdateQueuedMessage,
  ChatSkill,
  MessagePage,
  RunInput,
  ThreadSnapshot,
  ThreadSummary,
  ThreadNavigationEvent,
  ChatUsage,
  ToolInteraction,
  ToolResponse,
  ThreadStatus,
  ThreadBackgroundTask,
  ThreadCommandOutput,
  ThreadGoal,
} from '@aime/shared/threads';
import {
  askUserAnswerSchema,
  toolResponseSchema,
  runInputSchema,
  threadStreamStatusSchema,
} from '@aime/shared/threads';
import type { ProjectSummary } from '@aime/shared/projects';
import { ThreadError, threadErrorMessage } from './errors.js';
import {
  resolveFileReference,
  validateFileReference,
} from '../files/reference.js';
import type { ProjectThreadAccess } from '../projects/service.js';
import { threadScope } from './scope.js';
import { ThreadNavigationFeed } from './navigation-feed.js';
import { recoverQuestionInteractions } from './question-batch-recovery.js';
import {
  alreadyReceivedAnswers,
  questionResponses,
  queuedQuestionAnswer,
  type QuestionBatch,
  validateQuestionAnswers,
  validateToolResponse,
} from './tool-interactions.js';
import {
  ThreadBackgroundTasks,
  isBackgroundTaskActive,
  listActiveBackgroundTasks,
  type ThreadBackgroundTaskManager,
  summarizeBackgroundTask,
} from './background-tasks.js';

type Subscription = {
  userId: string;
  active: boolean;
  listener: (snapshot: ThreadSnapshot<UIMessage>, initial: boolean) => void;
  turnListener?: (snapshot: ChatTurnSnapshot, initial: boolean) => void;
  turnRevisions?: Map<string, string>;
  revoked?: (code?: string) => void;
  speech?: (event: SpeechEvent) => void | Promise<void>;
  pending: Promise<void>;
};

type StoredInteraction = ToolInteraction & { settings: ChatSettings };
type ThreadData = {
  runOrigin: { userId: string; settings: ChatSettings } | null;
  restartInput: {
    userId: string;
    input: RunInput;
    webhook?: ChannelWebhookEvent;
  } | null;
  recoveringTasks: boolean;
  recoveringTaskIds: string[];
  status: ThreadStatus;
  activeId: string | null;
  acceptedIds: string[];
  reasoningEffort: ChatSettings['reasoningEffort'];
  error: string | null;
  autoTitle: boolean;
  usage: ChatUsage | null;
  toolInteractions: StoredInteraction[];
  questionBatch: QuestionBatch | null;
};
type Runtime = {
  localRun?: boolean;
  issueStatus?: string;
  issueExecution?: Pick<
    IssueThreadObservation,
    'runId' | 'result' | 'actorThreadId'
  >;
  issueEvents: IssueThreadObservation[];
  issueRetry?: ReturnType<typeof setTimeout>;
  thread: StorageThreadType;
  data: ThreadData;
  goal: ThreadGoal | null;
  messages: UIMessage[];
  turnLocators: Map<string, string>;
  historyCursor: string | null;
  turnHistoryCurrent: boolean;
  partialTurnId?: string;
  changedMessages: Map<string, UIMessage>;
  removedMessageIds: Set<string>;
  activeMessageId: string | null;
  session?: ChatSession;
  sessionKey?: string;
  titleGeneration?: symbol;
  queueCount: number;
  queuedMessages: QueuedMessage[];
  listeners: Set<Subscription>;
  expiry?: ReturnType<typeof setTimeout>;
  broadcast?: ReturnType<typeof setTimeout>;
  navigationSignature?: string;
  backgroundTasks: ThreadBackgroundTask[];
  commandObservers?: Map<() => void, string>;
  backgroundObserver?: ThreadBackgroundTasks;
  backgroundTasksError: 'BACKGROUND_TASKS_UNAVAILABLE' | null;
  rejectedRoomRunId?: string;
};

export interface ChatRunner {
  isToolForceRendered?(name: string): boolean;
  toolDisplay?: TurnProjectionOptions['toolDisplay'];
  browsers?: ThreadBrowsers;
  resolveSettings?(
    settings: ChatSettings,
    userId?: string,
    projectId?: string,
    roomRole?: GroupChatThreadBinding['role'],
  ): Promise<ChatSettings>;
  sessionKey?(
    settings: ChatSettings,
    userId?: string,
    projectId?: string,
    roomRole?: GroupChatThreadBinding['role'],
  ): Promise<string>;
  getGoal?(threadId: string): Promise<ThreadGoal | null>;
  getConsumedTokens?(threadId: string): Promise<number | undefined>;
  clearGoal?(threadId: string): Promise<void>;
  projectFilesystem?(
    userId: string,
    projectId: string,
  ): Promise<WorkspaceFilesystem>;
  listSkills?(userId: string, projectId?: string): Promise<ChatSkill[]>;
  personalSharedDirectory?(userId: string): Promise<string>;
  validate(
    userId: string,
    input: RunInput | ChatSettings,
    projectId?: string,
    roomRole?: GroupChatThreadBinding['role'],
  ): Promise<void>;
  assertGroupChatAccess?(
    userId: string,
    thread: StorageThreadType,
  ): Promise<void>;
  assertGroupChatRun?(
    userId: string,
    thread: StorageThreadType,
    settings: ChatSettings,
  ): Promise<void>;
  createWorkspace(userId: string, projectId?: string): Promise<string>;
  pluginWorkspace?(
    pluginId: string,
    userId: string,
  ): Promise<string | undefined>;
  assertPluginAccess?(pluginId: string, userId: string): Promise<void>;
  removePersonalWorkspace?(userId: string, directory: string): Promise<void>;
  open(context: ChatSessionContext): Promise<ChatSession>;
}

type ThreadMemory = Pick<
  Memory,
  | 'createThread'
  | 'getThreadById'
  | 'updateThread'
  | 'listThreads'
  | 'recall'
  | 'saveMessages'
  | 'deleteThread'
>;
const PAGE_SIZE = 30;
const isChatThread = (thread: StorageThreadType) =>
  !groupChatThreadBinding(thread.metadata) &&
  !Object.hasOwn(thread.metadata ?? {}, 'goalJudge') &&
  (!thread.metadata?.automation ||
    (thread.metadata.automation as { visible?: boolean }).visible === true);
const isArchived = (thread: StorageThreadType) =>
  typeof thread.metadata?.archivedAt === 'string';
function ownsResultCleanup(
  thread: StorageThreadType,
  userId: string,
  callerThreadId?: string,
) {
  return (
    !!callerThreadId &&
    thread.metadata?.cleanupParentThreadId === callerThreadId &&
    thread.metadata?.createdBy === userId
  );
}
const initialData = (): ThreadData => ({
  runOrigin: null,
  restartInput: null,
  recoveringTasks: false,
  recoveringTaskIds: [],
  status: 'idle',
  activeId: null,
  acceptedIds: [],
  reasoningEffort: 'auto',
  error: null,
  autoTitle: true,
  usage: null,
  toolInteractions: [],
  questionBatch: null,
});
function dataOf(thread: StorageThreadType): ThreadData {
  const defaults = initialData();
  const metadata: Record<string, unknown> = {
    ...defaults,
    // Read old threads until their next access migrates them to top-level fields.
    ...(thread.metadata?.aime as Partial<ThreadData> | undefined),
    ...thread.metadata,
  };
  // Only retain our runtime fields; Mastra/OM metadata must not be replayed on save.
  const data = Object.fromEntries(
    Object.keys(defaults).map((key) => [key, metadata[key]]),
  ) as ThreadData;
  // Threads created before stream statuses were persisted retain recoverable HITL state.
  if (thread.metadata?.status === undefined) {
    data.status = data.error
      ? 'failed'
      : data.toolInteractions.some((item) => !item.response)
        ? 'suspended'
        : 'idle';
  } else if (data.status !== 'idle') {
    data.status =
      threadStreamStatusSchema.safeParse(data.status).data ?? 'failed';
  }
  // Older stream adapters persisted tool errors even after a successful run.
  if (data.status === 'success') data.error = null;
  return data;
}

const messageText = (input: RunInput) =>
  input.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');

// One process owns execution; subscribers only observe it. Closing a browser never aborts a run.
export class ThreadService {
  private navigation = new ThreadNavigationFeed(
    (userId) => this.navigationSnapshot(userId),
    (userId, projectId) => this.projectAccess(userId, projectId),
  );
  private runtimes = new Map<string, Runtime>();
  private locks = new Map<string, Promise<unknown>>();
  private closing = false;
  private recoveryWorker?: ThreadRestartRecovery;
  private issueObserver?: (
    id: number,
    status: ThreadStatus,
    execution?: IssueThreadObservation,
  ) => Promise<void>;

  setIssueObserver(observer: NonNullable<ThreadService['issueObserver']>) {
    this.issueObserver = observer;
  }

  private roomObserver?: (
    binding: GroupChatThreadBinding,
    status: ThreadStatus,
    error: string | null,
  ) => Promise<void>;
  constructor(
    private memory: ThreadMemory,
    private runner: ChatRunner,
    private projects?: ProjectThreadAccess,
    private backgroundTaskManager?: ThreadBackgroundTaskManager,
    private isSystemAdmin: (userId: string) => Promise<boolean> = async () =>
      false,
    private recovery?: {
      ownership: ThreadOwnership;
      manager?: RecoveryManager;
      userEnabled: (id: string) => Promise<boolean>;
    },
  ) {}

  setGroupChatObserver(observer: NonNullable<ThreadService['roomObserver']>) {
    this.roomObserver = observer;
  }

  /** Room records own these IDs. Repeated provisioning never creates another thread. */
  ensureGroupChatThread(
    input: GroupChatThreadBinding & {
      threadId: string;
      userId: string;
      projectId?: string;
      pluginId?: string;
      workspaceUserId?: string;
      title: string;
      settings: ChatSettings;
    },
  ) {
    return this.locked(input.threadId, async () => {
      const existing = await this.memory.getThreadById({
        threadId: input.threadId,
      });
      if (existing) {
        const binding = groupChatThreadBinding(existing.metadata);
        if (
          binding?.roomId !== input.roomId ||
          binding.memberId !== input.memberId ||
          binding.role !== input.role
        )
          throw new ThreadError('FORBIDDEN', 403);
        const runtime = this.runtimes.get(input.threadId);
        const data = runtime?.data ?? dataOf(existing);
        if (
          !this.recovery &&
          !runtime &&
          (data.activeId ||
            data.status === 'running' ||
            data.status === 'pending')
        ) {
          data.status = 'failed';
          data.activeId = null;
          data.error = 'RUN_INTERRUPTED';
          await this.memory.updateThread({
            id: existing.id,
            title: existing.title,
            metadata: {
              status: data.status,
              activeId: null,
              error: data.error,
            },
          });
          // Reconcile an interrupted run without erasing errors from a rejected submission.
          await this.roomObserver?.(binding, data.status, data.error);
        }
        return;
      }
      const workspace = input.pluginId
        ? await this.runner.pluginWorkspace?.(
            input.pluginId,
            input.workspaceUserId ?? input.userId,
          )
        : input.projectId
          ? await this.runner.createWorkspace(input.userId, input.projectId)
          : await this.runner.personalSharedDirectory?.(input.userId);
      if (!workspace) throw new ThreadError('WORKSPACE_UNAVAILABLE', 404);
      await this.memory.createThread({
        threadId: input.threadId,
        resourceId: groupChatResourceId(
          input.userId,
          input.projectId,
          input.pluginId,
        ),
        title: input.title,
        metadata: {
          ...input.settings,
          ...initialData(),
          reasoningEffort: input.settings.reasoningEffort,
          createdBy: input.userId,
          workspace,
          autoTitle: false,
          ...(input.pluginId
            ? { plugin: input.pluginId, workspacePlugin: input.pluginId }
            : {}),
          groupChat: {
            roomId: input.roomId,
            memberId: input.memberId,
            role: input.role,
          },
        },
      });
    });
  }

  async validateGroupChatSettings(
    userId: string,
    settings: ChatSettings,
    projectId?: string,
    role: GroupChatThreadBinding['role'] = 'worker',
  ) {
    const selected =
      (await this.runner.resolveSettings?.(
        settings,
        userId,
        projectId,
        role,
      )) ?? settings;
    // Opening a room is allowed before a model is configured; execution validates it.
    if (selected.model)
      await this.runner.validate(userId, selected, projectId, role);
  }

  /** Internal lifecycle operation; caller has checked room management permissions. */
  disposeGroupChatThread(
    roomId: string,
    threadId: string,
    remove = false,
    keepFailure = false,
  ) {
    return this.locked(threadId, async () => {
      const thread = await this.memory.getThreadById({ threadId });
      if (!thread) return;
      if (groupChatThreadBinding(thread.metadata)?.roomId !== roomId)
        throw new ThreadError('FORBIDDEN', 403);
      const runtime = this.runtimes.get(threadId);
      if (runtime) {
        clearTimeout(runtime.expiry);
        clearTimeout(runtime.broadcast);
        runtime.session?.abort();
        await runtime.session?.close();
        await runtime.backgroundObserver?.stop();
        for (const subscription of runtime.listeners) {
          subscription.active = false;
          subscription.revoked?.('THREAD_NOT_FOUND');
        }
        this.runtimes.delete(threadId);
        await this.recovery?.ownership.release(threadId);
      }
      if (remove) {
        await this.runner.browsers?.remove(threadId);
        await this.memory.deleteThread(threadId);
      } else if (!(keepFailure && dataOf(thread).status === 'failed')) {
        await this.memory.updateThread({
          id: threadId,
          title: thread.title,
          metadata: {
            status: 'idle',
            activeId: null,
            error: null,
            toolInteractions: [],
            questionBatch: null,
          },
        });
      }
      // The personal share/project directory belongs to the scope, never to this thread.
    });
  }

  subscribeNavigation(
    userId: string,
    send: (event: ThreadNavigationEvent) => void,
    close: () => void,
  ) {
    return this.navigation.subscribe(userId, send, close);
  }

  refreshNavigation(userId?: string) {
    this.navigation.refresh(userId);
  }

  /** Reuse chat snapshots for messages persisted by a native scheduled Agent. */
  async refreshAutomationThread(
    userId: string,
    id: string,
    event?: ChatSessionEvent,
  ) {
    const runtime = await this.runtime(userId, id);
    await this.locked(id, async () => {
      runtime.thread = (await this.memory.getThreadById({ threadId: id }))!;
      runtime.data.reasoningEffort = dataOf(runtime.thread).reasoningEffort;
      const history = await readTurnPage(this.memory, {
        threadId: id,
        resourceId: runtime.thread.resourceId,
      });
      for (const [turnId, cursor] of history.locators)
        runtime.turnLocators.set(turnId, cursor);
      for (const message of history.messages) this.upsert(runtime, message);
      this.publish(runtime);
    });
    if (event) await this.observe(runtime, event);
    this.refreshNavigation();
  }

  private async listChatThreads(resourceId: string, archived = false) {
    const result = await this.memory.listThreads({
      filter: { resourceId },
      page: 0,
      perPage: false,
      orderBy: { field: 'updatedAt', direction: 'DESC' },
    });
    return result.threads.filter(
      (thread) => isChatThread(thread) && isArchived(thread) === archived,
    );
  }

  private async navigationSnapshot(
    userId: string,
  ): Promise<ThreadNavigationEvent> {
    const projects: ProjectSummary[] = [];
    if (this.projects?.list) {
      for (let page = 0; ; page++) {
        const result = await this.projects.list(userId, page, 100, 'all');
        projects.push(...result.projects);
        if (!result.hasMore) break;
      }
    }
    const threads = new Map<string, ThreadSummary>();
    if (await this.isSystemAdmin(userId)) {
      for (const thread of await this.summaries(
        await this.listChatThreads('system:automations'),
      ))
        threads.set(thread.id, thread);
    }
    for (const projectId of [
      undefined,
      ...projects.map((project) => project.id),
    ]) {
      const chatThreads = await this.listChatThreads(
        projectId ? `project:${projectId}` : `user:${userId}`,
      );
      for (const thread of await this.summaries(chatThreads))
        threads.set(thread.id, thread);
    }
    // Recheck membership after reading the summaries, before releasing the snapshot.
    const visible: ProjectSummary[] = [];
    for (const project of projects) {
      try {
        const { role } = await this.projectAccess(userId, project.id);
        visible.push({ ...project, role });
      } catch (error) {
        if (!(error instanceof ThreadError) || error.status !== 404)
          throw error;
      }
    }
    const allowed = new Set(visible.map((project) => project.id));
    return {
      type: 'snapshot',
      projects: visible,
      archivedThreads: await this.listArchivedThreads(userId),
      threads: [...threads.values()].filter(
        (thread) => !thread.projectId || allowed.has(thread.projectId),
      ),
    };
  }

  private locked<T>(id: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(action);
    this.locks.set(id, next);
    void next
      .finally(() => {
        if (this.locks.get(id) === next) this.locks.delete(id);
      })
      .catch(() => undefined);
    return next;
  }

  private async accessible(
    userId: string,
    id: string,
    includeArchived = false,
  ) {
    const thread = await this.memory.getThreadById({ threadId: id });
    if (!thread) throw new ThreadError('THREAD_NOT_FOUND', 404);
    const scope = threadScope(thread.resourceId);
    const roomBinding = groupChatThreadBinding(thread.metadata);
    if (scope.type === 'system') {
      if (!(await this.isSystemAdmin(userId)))
        throw new ThreadError('THREAD_NOT_FOUND', 404);
    } else if (scope.type === 'project') {
      await this.projectAccess(userId, scope.projectId);
    } else if (
      scope.userId !== userId &&
      (!roomBinding || !this.runner.assertGroupChatAccess)
    )
      throw new ThreadError('THREAD_NOT_FOUND', 404);
    if (roomBinding && this.runner.assertGroupChatAccess)
      await this.runner.assertGroupChatAccess(userId, thread);
    if (!includeArchived && isArchived(thread))
      throw new ThreadError('THREAD_NOT_FOUND', 404);
    for (const plugin of new Set([
      thread.metadata?.plugin,
      thread.metadata?.workspacePlugin,
    ])) {
      if (typeof plugin === 'string')
        await this.runner.assertPluginAccess?.(plugin, userId);
    }
    return thread;
  }

  private async projectAccess(userId: string, projectId: string) {
    if (!this.projects) throw new ThreadError('PROJECT_NOT_FOUND', 404);
    return this.projects.assertMember(userId, projectId);
  }

  private async manageable(userId: string, thread: StorageThreadType) {
    if (groupChatThreadBinding(thread.metadata))
      throw new ThreadError('FORBIDDEN', 403);
    const { projectId } = threadScope(thread.resourceId);
    if (projectId) {
      const { role } = await this.projectAccess(userId, projectId);
      if (role === 'member' && thread.metadata?.createdBy !== userId)
        throw new ThreadError('FORBIDDEN', 403);
    }
  }

  private async scopeLocked<T>(
    userId: string,
    id: string,
    action: () => Promise<T>,
    includeArchived = false,
  ) {
    const thread = await this.accessible(userId, id, includeArchived);
    const { projectId } = threadScope(thread.resourceId);
    return projectId
      ? this.locked(`project:${projectId}`, () => this.locked(id, action))
      : this.locked(id, action);
  }

  async activeBackgroundThreadIds(resourceId: string, threadId?: string) {
    const tasks = await listActiveBackgroundTasks(this.backgroundTaskManager, {
      resourceId,
      threadId,
    });
    return new Set(
      tasks.flatMap((task) => (task.threadId ? [task.threadId] : [])),
    );
  }

  private async summaries(threads: StorageThreadType[]) {
    const resources = new Set(
      threads.filter((t) => !this.runtimes.has(t.id)).map((t) => t.resourceId),
    );
    const active = new Set<string>();
    await Promise.all(
      [...resources].map(async (resourceId) => {
        for (const id of await this.activeBackgroundThreadIds(resourceId))
          active.add(id);
      }),
    );
    return threads.map((thread) =>
      this.summary(thread, this.runtimes.get(thread.id), active.has(thread.id)),
    );
  }

  private summary(
    thread: StorageThreadType,
    runtime?: Runtime,
    storedBackgroundWork = false,
  ): ThreadSummary {
    const data = runtime?.data ?? dataOf(thread);
    const backgroundWork =
      runtime?.backgroundTasks.some(isBackgroundTaskActive) ||
      storedBackgroundWork;
    const interrupted = data.activeId && !runtime && !this.recovery;
    return {
      id: thread.id,
      projectId: threadScope(thread.resourceId).projectId ?? null,
      plugin:
        typeof thread.metadata?.plugin === 'string'
          ? thread.metadata.plugin
          : undefined,
      createdBy:
        typeof thread.metadata?.createdBy === 'string'
          ? thread.metadata.createdBy
          : undefined,
      title: thread.title ?? '',
      agentId:
        typeof thread.metadata?.agentId === 'string'
          ? thread.metadata.agentId
          : null,
      model:
        typeof thread.metadata?.model === 'string'
          ? thread.metadata.model
          : null,
      reasoningEffort: data.reasoningEffort,
      createdAt: new Date(thread.createdAt).toISOString(),
      updatedAt: new Date(thread.updatedAt).toISOString(),
      archivedAt: isArchived(thread)
        ? String(thread.metadata!.archivedAt)
        : null,
      status: backgroundWork ? 'running' : interrupted ? 'failed' : data.status,
      error: backgroundWork
        ? null
        : interrupted
          ? 'RUN_INTERRUPTED'
          : data.error,
      queueCount: runtime?.queueCount ?? 0,
      queue: runtime?.queuedMessages ?? [],
    };
  }

  private snapshot(runtime: Runtime): ThreadSnapshot<UIMessage> {
    return {
      thread: this.summary(runtime.thread, runtime),
      messages: runtime.messages,
      activeMessageId: runtime.activeMessageId,
      usage: runtime.data.usage,
      goal: runtime.goal,
      backgroundTasks: runtime.backgroundTasks,
      backgroundTasksError: runtime.backgroundTasksError,
      commandSessions: runtime.session?.commands?.list() ?? [],
      toolInteractions: runtime.data.toolInteractions.map((item) => ({
        id: item.id,
        turnId: item.turnId,
        kind: item.kind,
        runId: item.runId,
        toolCallId: item.toolCallId,
        toolName: item.toolName,
        input: item.input,
        suspendPayload: item.suspendPayload,
        resumeSchema: item.resumeSchema,
        response: item.response,
      })),
    };
  }

  private taskSummaries(snapshot: ThreadSnapshot<UIMessage>) {
    return {
      backgroundTasks: snapshot.backgroundTasks?.map(
        ({
          id,
          toolCallId,
          toolName,
          status,
          createdAt,
          args,
          progressVersion,
        }) => ({
          id,
          toolCallId,
          toolName,
          status,
          createdAt,
          // Commands have a separate output stream, opened by the preview.
          progressVersion:
            toolName === 'exec_command' || toolName === 'exec'
              ? undefined
              : progressVersion,
          displayDescription: toolDisplay(
            toolName,
            args,
            this.runner.toolDisplay?.(toolName),
          ).displayDescription,
        }),
      ),
      commandSessions: snapshot.commandSessions?.map(
        ({ sessionId, status, pid, tty, exitCode, createdAt, cmd }) => ({
          sessionId,
          status,
          pid,
          tty,
          exitCode,
          createdAt,
          displayDescription: toolDisplay('exec_command', { cmd })
            .displayDescription,
        }),
      ),
    };
  }

  // Raw message history and the legacy SSE view use the same per-call boundary.
  publicMessages<T extends { messages: UIMessage[] }>(page: T) {
    return {
      ...page,
      messages: summarizeMessageTools(page.messages, this.runner),
    };
  }

  publicSnapshot(snapshot: ThreadSnapshot<UIMessage>) {
    return {
      ...this.publicMessages(snapshot),
      ...this.taskSummaries(snapshot),
      toolInteractions: snapshot.toolInteractions?.filter(
        (item) => !item.response,
      ),
    };
  }

  private turnSnapshot(
    runtime: Runtime,
    snapshot: ThreadSnapshot<UIMessage>,
    initial: boolean,
  ): ChatTurnSnapshot {
    const state = {
      thread: snapshot.thread,
      activeMessageId: snapshot.activeMessageId,
      usage: snapshot.usage,
      goal: snapshot.goal,
      ...this.taskSummaries(snapshot),
      backgroundTasksError: snapshot.backgroundTasksError,
      toolInteractions: snapshot.toolInteractions,
    };
    // Native replay can include older, partial storage windows. The overview
    // only publishes the complete recent window; older turns use cursor paging.
    const turns = groupTurns(runtime.messages).slice(-TURN_PAGE_SIZE);
    const batch = runtime.data.questionBatch;
    return {
      ...state,
      // Completed approvals belong in details, not every status event.
      toolInteractions: state.toolInteractions?.filter(
        (item) => !item.response && !queuedQuestionAnswer(batch, item),
      ),
      turns: turns.map((turn) =>
        this.summarizeTurn(
          runtime.thread.id,
          turn,
          runtime.turnLocators.get(turn.id),
          state.toolInteractions,
          batch,
        ),
      ),
      removedTurnIds: snapshot.removedMessageIds,
      ...activeTurnState(
        turns,
        snapshot.activeMessageId,
        snapshot.thread.status,
      ),
      canContinue: canContinueThread(
        runtime.messages,
        snapshot.thread,
        runtime.data.toolInteractions,
      ),
      ...(initial
        ? {
            history: {
              cursor: runtime.historyCursor,
              hasMore: !!runtime.historyCursor,
            },
          }
        : {}),
    };
  }

  private publish(runtime: Runtime, throttle = false) {
    const send = () => {
      runtime.broadcast = undefined;
      const snapshot = {
        ...this.snapshot(runtime),
        messages: [...runtime.changedMessages.values()],
        removedMessageIds: [...runtime.removedMessageIds],
      };
      runtime.changedMessages.clear();
      runtime.removedMessageIds.clear();
      const turnSnapshot = [...runtime.listeners].some(
        (item) => item.turnListener,
      )
        ? this.turnSnapshot(runtime, snapshot, false)
        : undefined;
      const signature = JSON.stringify(snapshot.thread);
      if (signature !== runtime.navigationSignature) {
        runtime.navigationSignature = signature;
        if (
          snapshot.thread.error !== 'THREAD_NOT_FOUND' &&
          !isArchived(runtime.thread) &&
          isChatThread(runtime.thread)
        )
          this.navigation.publish(runtime.thread.resourceId!, {
            type: 'upsert',
            thread: snapshot.thread,
          });
      }
      for (const subscription of runtime.listeners)
        void this.deliver(
          runtime,
          subscription,
          snapshot,
          false,
          undefined,
          turnSnapshot,
        );
    };
    if (throttle) {
      runtime.broadcast ??= setTimeout(send, 50);
    } else {
      clearTimeout(runtime.broadcast);
      send();
    }
  }

  private deliver(
    runtime: Runtime,
    subscription: Subscription,
    snapshot: ThreadSnapshot<UIMessage> | null,
    initial: boolean,
    speech?: SpeechEvent,
    turnSnapshot?: ChatTurnSnapshot,
  ) {
    // Serialize authorization and delivery so delayed membership reads cannot reorder SSE events.
    subscription.pending = subscription.pending
      .then(async () => {
        if (!subscription.active) return;
        const { projectId } = threadScope(runtime.thread.resourceId);
        if (projectId) await this.projectAccess(subscription.userId, projectId);
        if (subscription.active) {
          if (speech) await subscription.speech?.(speech);
          else if (snapshot && subscription.turnListener) {
            const projected =
              turnSnapshot ?? this.turnSnapshot(runtime, snapshot, initial);
            const previous =
              subscription.turnRevisions ?? new Map<string, string>();
            const turns = projected.turns.filter(
              (turn) =>
                initial ||
                previous.get(turn.id) !==
                  `${turn.revision}:${turn.cursor ?? ''}`,
            );
            subscription.turnRevisions = new Map(
              projected.turns.map((turn) => [
                turn.id,
                `${turn.revision}:${turn.cursor ?? ''}`,
              ]),
            );
            subscription.turnListener({ ...projected, turns }, initial);
          } else if (snapshot) subscription.listener(snapshot, initial);
        }
      })
      .catch(() => {
        subscription.active = false;
        runtime.listeners.delete(subscription);
        subscription.revoked?.();
        this.release(runtime);
      });
    return subscription.pending;
  }

  private release(runtime: Runtime) {
    clearTimeout(runtime.expiry);
    if (
      this.closing ||
      runtime.issueRetry ||
      this.busy(runtime) ||
      this.hasRunningCommands(runtime) ||
      runtime.session?.speech?.active ||
      runtime.listeners.size ||
      runtime.backgroundTasks.some(
        (task) => task.status === 'pending' || task.status === 'running',
      )
    )
      return;
    runtime.expiry = setTimeout(() => {
      void this.locked(runtime.thread.id, async () => {
        if (
          this.runtimes.get(runtime.thread.id) !== runtime ||
          this.busy(runtime) ||
          runtime.listeners.size ||
          this.hasRunningCommands(runtime) ||
          runtime.session?.speech?.active ||
          runtime.backgroundTasks.some(isBackgroundTaskActive)
        )
          return;
        await runtime.backgroundObserver?.stop();
        await runtime.session?.close();
        this.runtimes.delete(runtime.thread.id);
        await this.recovery?.ownership.release(runtime.thread.id);
      }).catch(() => console.error('Thread cleanup failed', runtime.thread.id));
    }, 15 * 60_000);
    runtime.expiry.unref();
  }

  private async save(runtime: Runtime) {
    const issueId = runtime.thread.metadata?.issueId;
    const issueKey = `${runtime.issueExecution?.runId ?? ''}:${runtime.data.status}`;
    if (
      typeof issueId === 'number' &&
      runtime.issueExecution &&
      runtime.data.status !== 'idle' &&
      runtime.data.status !== 'running' &&
      runtime.data.status !== 'pending' &&
      runtime.issueStatus !== issueKey &&
      !runtime.issueEvents.some(
        (event) => `${event.runId}:${event.status}` === issueKey,
      )
    ) {
      runtime.issueEvents.push({
        threadId: runtime.thread.id,
        ...runtime.issueExecution,
        status: runtime.data.status,
        error: runtime.data.error,
      });
    }
    runtime.thread = await this.memory.updateThread({
      id: runtime.thread.id,
      title: runtime.thread.title,
      metadata: {
        // Mastra patchThread merges metadata; do not replay stale Mastra/OM fields from the runtime cache.
        model: runtime.thread.metadata?.model ?? null,
        agentId: runtime.thread.metadata?.agentId ?? null,
        // Preserve pre-migration drafts until the first native session accepts them.
        ...(runtime.thread.metadata?.queue === undefined &&
        runtime.thread.metadata?.aime
          ? {
              queue: (runtime.thread.metadata.aime as Record<string, unknown>)
                .queue,
            }
          : {}),
        ...structuredClone(runtime.data),
        ...(typeof issueId === 'number'
          ? {
              issueExecution: runtime.issueExecution,
              issueEvents: structuredClone(runtime.issueEvents),
            }
          : {}),
        // The Postgres adapter shallow-merges, then JSON-serializes metadata.
        // An undefined legacy key is omitted from the persisted JSON.
        ...(runtime.thread.metadata?.aime !== undefined
          ? { aime: undefined }
          : {}),
      },
    });
    if (
      typeof issueId === 'number' &&
      this.issueObserver &&
      (runtime.issueStatus !== issueKey || runtime.issueEvents.length)
    ) {
      try {
        // The persisted outbox survives a failed database write or process restart.
        // Report current state even when retrying an older completion event.
        if (runtime.issueEvents.length) {
          for (const event of runtime.issueEvents)
            await this.issueObserver(issueId, runtime.data.status, event);
        } else await this.issueObserver(issueId, runtime.data.status);
        runtime.thread = await this.memory.updateThread({
          id: runtime.thread.id,
          title: runtime.thread.title,
          metadata: { issueEvents: [], issueStatus: issueKey },
        });
        runtime.issueEvents = [];
        runtime.issueStatus = issueKey;
        clearTimeout(runtime.issueRetry);
        runtime.issueRetry = undefined;
      } catch {
        console.error('Could not persist issue status', runtime.thread.id);
        if (!this.closing && !runtime.issueRetry) {
          runtime.issueRetry = setTimeout(() => {
            runtime.issueRetry = undefined;
            void this.locked(runtime.thread.id, () => this.save(runtime)).catch(
              () =>
                console.error('Could not retry issue event', runtime.thread.id),
            );
          }, 1000);
          runtime.issueRetry.unref();
        }
      }
    }
    const binding = groupChatThreadBinding(runtime.thread.metadata);
    if (binding && this.roomObserver) {
      try {
        await this.roomObserver(
          binding,
          runtime.data.status,
          runtime.data.error,
        );
      } catch {
        console.error(
          'Could not persist group chat agent status',
          runtime.thread.id,
        );
      }
    }
  }

  private backgroundFailed(runtime: Runtime, error: unknown) {
    console.error('Thread background task subscription failed', error);
    runtime.backgroundTasksError = 'BACKGROUND_TASKS_UNAVAILABLE';
    this.publish(runtime);
  }

  private busy(runtime: Runtime) {
    return (
      runtime.data.status === 'running' ||
      runtime.data.status === 'pending' ||
      runtime.queueCount > 0
    );
  }

  private hasRunningCommands(runtime: Runtime) {
    return (
      runtime.session?.commands
        ?.list()
        .some((command) => command.status !== 'exited') ?? false
    );
  }

  private observe(runtime: Runtime, event: ChatSessionEvent) {
    if (this.closing) return Promise.resolve();
    // Audio is ephemeral: authorize live listeners without persisting chunks or locking storage.
    if (event.type === 'speech') {
      if (this.runtimes.get(runtime.thread.id) !== runtime)
        return Promise.resolve();
      return Promise.all(
        [...runtime.listeners].map((subscription) =>
          this.deliver(runtime, subscription, null, false, event.event),
        ),
      ).then(() => this.release(runtime));
    }
    // Serialize snapshot/storage updates only. Mastra schedules all model work.
    return this.locked(runtime.thread.id, async () => {
      if (this.runtimes.get(runtime.thread.id) !== runtime) return;
      if (groupChatThreadBinding(runtime.thread.metadata)) {
        const runId =
          event.type === 'interaction'
            ? event.interaction.runId
            : event.type === 'status' || event.type === 'error'
              ? event.runId
              : undefined;
        if (runId && runId === runtime.rejectedRoomRunId) return;
        if (
          event.type === 'interaction' ||
          (event.type === 'status' && event.status === 'suspended')
        ) {
          runtime.rejectedRoomRunId = runId;
          const session = runtime.session;
          runtime.session = undefined;
          session?.abort();
          await session?.close();
          runtime.data.toolInteractions = [];
          runtime.data.questionBatch = null;
          runtime.data.status = 'failed';
          runtime.data.error = 'ROOM_SUSPEND_NOT_SUPPORTED';
          runtime.data.activeId = null;
          runtime.activeMessageId = null;
          await this.save(runtime);
          this.publish(runtime);
          this.release(runtime);
          return;
        }
      }
      if (event.type === 'origin') {
        if (!this.recovery) return;
        const origin = runtime.data.runOrigin;
        if (
          origin?.userId !== event.userId ||
          origin.settings.agentId !== event.settings.agentId ||
          origin.settings.model !== event.settings.model ||
          origin.settings.reasoningEffort !== event.settings.reasoningEffort
        ) {
          runtime.data.runOrigin = {
            userId: event.userId,
            settings: event.settings,
          };
          await this.save(runtime);
        }
        return;
      }
      if (event.type === 'commands') {
        // Read the live registry, so delayed events cannot restore released handles.
        this.publish(runtime);
        this.release(runtime);
        return;
      }
      if (event.type === 'goal') {
        // Read native state after taking the lock. A late event must never
        // restore the objective that the user has just cleared.
        const goal = (await this.runner.getGoal?.(runtime.thread.id)) ?? null;
        runtime.goal =
          goal && event.objective === goal.objective
            ? {
                ...goal,
                evaluating: event.evaluating,
                waitingForUser: event.waitingForUser,
              }
            : goal && goal.id === runtime.goal?.id
              ? { ...runtime.goal, ...goal }
              : goal;
        this.publish(runtime, true);
        return;
      }
      if (event.type === 'reconcile') {
        if (
          runtime.data.restartInput &&
          event.persistedInputIds?.includes(runtime.data.restartInput.input.id)
        ) {
          runtime.data.restartInput = null;
          await this.save(runtime);
        }
        if (!event.messages.length && !event.removedMessageIds.length) return;
        // The runtime can already have this page from opening the thread, or
        // have received a stored result before the end-of-turn refresh.
        const known = new Map(runtime.messages.map((item) => [item.id, item]));
        const changes = event.messages.filter(
          (message) => !isDeepStrictEqual(known.get(message.id), message),
        );
        if (!changes.length && !event.removedMessageIds.length) return;
        runtime.turnHistoryCurrent = false;
        const removed = new Set(event.removedMessageIds);
        runtime.messages = runtime.messages.filter(
          (message) => !removed.has(message.id),
        );
        for (const id of removed) {
          runtime.changedMessages.delete(id);
          runtime.removedMessageIds.add(id);
        }
        for (const message of changes) this.upsert(runtime, message);
        if (runtime.activeMessageId && removed.has(runtime.activeMessageId))
          runtime.activeMessageId = null;
        this.publish(runtime, true);
        return;
      }
      if (event.type === 'message') {
        if (
          !event.active &&
          isDeepStrictEqual(
            runtime.messages.find((item) => item.id === event.message.id),
            event.message,
          )
        )
          return;
        this.upsert(runtime, event.message);
        if (
          event.active &&
          runtime.issueExecution &&
          event.message.role === 'assistant'
        ) {
          const text = event.message.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n');
          if (text.trim()) runtime.issueExecution.result = text.slice(-12000);
        }
        if (event.active && runtime.data.activeId)
          runtime.activeMessageId =
            runtime.messages.find((message) =>
              threadMessageSourceIds(message).includes(event.message.id),
            )?.id ?? null;
        this.publish(runtime, true);
        return;
      }
      if (event.type === 'queue') {
        runtime.queueCount = event.count;
        if (event.messages) runtime.queuedMessages = event.messages;
        this.publish(runtime, true);
        this.release(runtime);
        return;
      }
      if (event.type === 'usage')
        runtime.data.usage = await this.withConsumedTokens(
          runtime.thread.id,
          event.usage,
        );
      else if (event.type === 'interaction') {
        const pending = {
          ...event.interaction,
          turnId: groupTurns(runtime.messages).at(-1)?.id,
          settings: event.settings,
        };
        runtime.data.toolInteractions = [
          ...runtime.data.toolInteractions.filter(
            (item) =>
              item.runId !== pending.runId ||
              item.toolCallId !== pending.toolCallId,
          ),
          pending,
        ].slice(-100);
      } else if (event.type === 'error') {
        if (
          runtime.data.status === 'canceled' ||
          (event.runId &&
            runtime.data.activeId &&
            event.runId !== runtime.data.activeId)
        )
          return;
        if (
          typeof runtime.thread.metadata?.issueId === 'number' &&
          event.runId &&
          runtime.issueExecution?.runId !== event.runId
        )
          runtime.issueExecution = { runId: event.runId, result: '' };
        runtime.data.error = threadErrorMessage(event.error);
        runtime.data.questionBatch = null;
        runtime.data.status = 'failed';
        runtime.data.activeId = null;
        runtime.activeMessageId = null;
      } else if (event.type === 'status') {
        if (event.status === 'running' || event.status === 'pending') {
          if (
            typeof runtime.thread.metadata?.issueId === 'number' &&
            runtime.issueExecution?.runId !== event.runId
          )
            runtime.issueExecution = { runId: event.runId, result: '' };
          runtime.data.activeId = event.runId;
          runtime.data.error = null;
        } else if (
          runtime.data.activeId &&
          runtime.data.activeId !== event.runId
        )
          return;
        runtime.data.status = event.status;
        if (
          runtime.data.questionBatch?.runId === event.runId &&
          !['running', 'pending', 'suspended', 'waiting'].includes(event.status)
        )
          runtime.data.questionBatch = null;
        if (event.status === 'success') runtime.data.error = null;
        if (runtime.goal) {
          runtime.goal.evaluating = false;
          if (event.status === 'running') runtime.goal.waitingForUser = false;
        }
        if (event.status !== 'running' && event.status !== 'pending') {
          runtime.turnHistoryCurrent = false;
          runtime.data.activeId = null;
          runtime.activeMessageId = null;
          runtime.messages = groupTurns(runtime.messages)
            .slice(-TURN_PAGE_SIZE)
            .flatMap((turn) => turn.messages);
        }
      }
      if (event.type === 'status' || event.type === 'error') {
        if (unfinishedTurn(runtime.data.status)) runtime.localRun = true;
        else {
          runtime.localRun = false;
          runtime.data.restartInput = null;
        }
      }
      await this.save(runtime);
      if (event.type === 'status' && event.status === 'suspended')
        await this.resumeNextQuestion(runtime);
      this.publish(runtime);
      this.release(runtime);
    }).catch((error: unknown) => {
      runtime.data.error = threadErrorMessage(error);
      runtime.data.status = 'failed';
      this.publish(runtime);
    });
  }

  private async session(
    runtime: Runtime,
    settings: ChatSettings,
    handoff: boolean | 'recover' = true,
    actorId?: string,
  ) {
    // Tool replies and compaction continue the existing native session, even if
    // its stored configuration has since been edited or removed.
    if (runtime.session && !handoff) return runtime.session;
    const scope = threadScope(runtime.thread.resourceId);
    const key = await this.runner.sessionKey?.(
      settings,
      actorId ??
        scope.userId ??
        String(runtime.thread.metadata?.createdBy ?? ''),
      scope.projectId,
      groupChatThreadBinding(runtime.thread.metadata)?.role,
    );
    if (runtime.session && key !== runtime.sessionKey) {
      if (
        this.busy(runtime) ||
        this.hasRunningCommands(runtime) ||
        runtime.session.speech?.active ||
        runtime.data.toolInteractions.some((item) => !item.response) ||
        runtime.backgroundTasks.some(isBackgroundTaskActive) ||
        runtime.goal?.status === 'active'
      )
        throw new ThreadError('AGENT_CHANGE_BUSY', 409);
      await runtime.session.close();
      runtime.session = undefined;
    }
    if (!runtime.session) {
      if (
        this.recovery &&
        !(await this.recovery.ownership.acquire(runtime.thread.id))
      )
        throw new ThreadError('THREAD_BUSY', 409);
      try {
        runtime.session = await this.runner.open({
          actorId,
          thread: runtime.thread,
          settings,
          onEvent: (event) => this.observe(runtime, event),
        });
      } catch (error) {
        await this.recovery?.ownership.release(runtime.thread.id);
        throw error;
      }
      runtime.sessionKey = key;
    }
    // Checkpoint each pre-migration draft only after native acceptance. This is
    // an upgrade handoff; all new input goes directly to the native queue.
    const legacy = runtime.thread.metadata?.queue;
    if (handoff === true && Array.isArray(legacy)) {
      do {
        const raw = legacy[0];
        const parsed = runInputSchema.safeParse(raw);
        if (legacy.length && parsed.success)
          await runtime.session.send(parsed.data);
        else if (legacy.length && !raw?.resume && !raw?.backgroundTask)
          throw new ThreadError('VALIDATION_ERROR', 400);
        legacy.shift();
        runtime.thread = await this.memory.updateThread({
          id: runtime.thread.id,
          title: runtime.thread.title,
          metadata: {
            queue: legacy.length ? [...legacy] : undefined,
            backgroundContinuations: undefined,
            paused: undefined,
            failedInput: undefined,
          },
        });
      } while (legacy.length);
    }
    return runtime.session;
  }

  private async withConsumedTokens(id: string, usage: ChatUsage) {
    if (!this.runner.getConsumedTokens) return usage;
    let consumedTokens: number | undefined;
    try {
      consumedTokens = await this.runner.getConsumedTokens(id);
    } catch {
      // Accounting availability must not interrupt the chat.
      console.error('Failed to read conversation token usage', id);
    }
    return { ...usage, consumedTokens };
  }

  private async runtime(
    userId: string,
    id: string,
    historyMode: 'turns' | 'messages' = 'turns',
  ) {
    const thread = await this.accessible(userId, id);
    const cached = this.runtimes.get(id);
    if (cached) return cached;
    const data = dataOf(thread);
    if (data.usage) data.usage = await this.withConsumedTokens(id, data.usage);
    const batch = data.questionBatch;
    const readWholeTurns = historyMode === 'turns' || !!batch;
    const history = readWholeTurns
      ? await readTurnPage(this.memory, {
          threadId: id,
          resourceId: thread.resourceId,
        })
      : {
          ...(await this.history(userId, id)),
          locators: new Map<string, string>(),
          cursor: null,
        };
    const messages = readWholeTurns
      ? history.messages
      : mergeThreadMessages([], history.messages);
    // A thread saved by an older version can be reopened between two questions.
    // Bind accepted siblings as well, so the last resume preserves both answers.
    const pendingRunIds = new Set(
      data.toolInteractions
        .filter((item) => !item.turnId && !item.response)
        .map((item) => item.runId),
    );
    if (pendingRunIds.size) {
      const turnId = groupTurns(messages).at(-1)?.id;
      for (const item of data.toolInteractions)
        if (pendingRunIds.has(item.runId)) item.turnId ??= turnId;
    }
    const interruptedBatch =
      batch &&
      ['pending', 'running', 'suspended', 'waiting'].includes(data.status) &&
      (!data.activeId || data.activeId === batch.runId);
    const recovered = interruptedBatch
      ? recoverQuestionInteractions(batch, data.toolInteractions, messages)
      : undefined;
    if (batch && !recovered) data.questionBatch = null;
    if (recovered) {
      data.toolInteractions = recovered;
      data.activeId = null;
      data.error = null;
      data.status = 'suspended';
    } else if (
      this.recovery &&
      unfinishedTurn(data.status) &&
      data.toolInteractions.some((item) => !item.response)
    ) {
      data.activeId = null;
      data.status = 'suspended';
    } else if (
      interruptedBatch ||
      (!this.recovery &&
        (data.activeId ||
          (typeof thread.metadata?.issueId === 'number' &&
            (data.status === 'pending' || data.status === 'running'))))
    ) {
      data.activeId = null;
      data.error = 'RUN_INTERRUPTED';
      data.status = 'failed';
    }
    const runtime: Runtime = {
      thread,
      data,
      issueStatus: thread.metadata?.issueStatus as string | undefined,
      issueExecution: thread.metadata
        ?.issueExecution as Runtime['issueExecution'],
      issueEvents: structuredClone(
        (thread.metadata?.issueEvents ?? []) as IssueThreadObservation[],
      ),
      goal: (await this.runner.getGoal?.(id)) ?? null,
      messages,
      turnLocators: history.locators,
      historyCursor: history.cursor,
      turnHistoryCurrent:
        readWholeTurns ||
        (!history.hasMore && groupTurns(messages).length <= TURN_PAGE_SIZE),
      partialTurnId:
        !readWholeTurns && history.hasMore && messages[0]?.role === 'assistant'
          ? messages[0].id
          : undefined,
      changedMessages: new Map(),
      removedMessageIds: new Set(),
      queueCount: 0,
      queuedMessages: [],
      activeMessageId: null,
      listeners: new Set(),
      backgroundTasks: [],
      backgroundTasksError: null,
    };
    if (
      batch ||
      (!this.recovery && dataOf(thread).activeId) ||
      data.status !== dataOf(thread).status ||
      thread.metadata?.aime !== undefined ||
      runtime.issueEvents.length ||
      (runtime.issueExecution &&
        runtime.issueStatus !==
          `${runtime.issueExecution.runId}:${data.status}`)
    )
      await this.save(runtime);
    this.runtimes.set(id, runtime);
    if (this.backgroundTaskManager) {
      runtime.backgroundObserver = new ThreadBackgroundTasks(
        this.backgroundTaskManager,
        { threadId: id, resourceId: thread.resourceId! },
        (tasks) => {
          runtime.backgroundTasks = tasks;
          runtime.backgroundTasksError = null;
          this.publish(runtime, true);
          this.release(runtime);
        },
        (error) => this.backgroundFailed(runtime, error),
      );
      try {
        await runtime.backgroundObserver.ready;
      } catch (error) {
        await runtime.backgroundObserver.stop();
        clearTimeout(runtime.broadcast);
        this.runtimes.delete(id);
        throw error;
      }
    }
    await this.resumeNextQuestion(runtime);
    this.release(runtime);
    return runtime;
  }

  /** Start after the HTTP listener, plugins and workers are ready. */
  startRecovery() {
    const recovery = this.recovery;
    if (!recovery || this.closing) return;
    this.recoveryWorker ??= new ThreadRestartRecovery(
      () => restartCandidates(this.memory, recovery.manager),
      (id, tasks) =>
        this.locked(id, async () => {
          if (this.closing) return true;
          if (!(await recovery.ownership.acquire(id))) {
            const stored = id
              ? await this.memory.getThreadById({ threadId: id })
              : null;
            if (
              unfinishedTurn(stored?.metadata?.status) ||
              stored?.metadata?.recoveringTasks
            )
              return false;
            for (const taskId of tasks) {
              const task = await recovery.manager?.getTask(taskId);
              if (unfinishedTurn(task?.status)) return false;
            }
            return true;
          }
          try {
            const thread = id
              ? await this.memory.getThreadById({ threadId: id })
              : null;
            if (
              !id ||
              thread?.metadata?.automation ||
              thread?.metadata?.goalJudge
            )
              return (
                !recovery.manager ||
                (await recoverOtherTasks(recovery.manager, tasks))
              );
            if (!thread || !recoverableThread(thread)) {
              for (const taskId of tasks)
                await this.backgroundTaskManager?.cancel(taskId);
              return true;
            }
            return await this.recoverThread(thread, tasks);
          } finally {
            if (!this.runtimes.get(id)?.session)
              await recovery.ownership.release(id);
          }
        }),
    );
    return this.recoveryWorker.start();
  }

  private async recoverThread(thread: StorageThreadType, taskIds: Set<string>) {
    const recovery = this.recovery!;
    const data = dataOf(thread);
    const id = thread.id;
    for (const taskId of data.recoveringTaskIds) taskIds.add(taskId);
    const manager = recovery.manager;
    const tasks = manager
      ? (
          await Promise.all(
            [...taskIds].map((taskId) => manager.getTask(taskId)),
          )
        ).filter(
          (task): task is BackgroundTask =>
            !!task &&
            task.threadId === id &&
            task.resourceId === thread.resourceId,
        )
      : [];
    if (
      (!unfinishedTurn(data.status) || this.runtimes.get(id)?.localRun) &&
      !tasks.length &&
      !data.recoveringTasks
    )
      return true;
    // A crash leaves a live native lease until the last heartbeat expires.
    if (
      tasks.some(
        (task) =>
          task.ownerId &&
          task.ownerId !== manager?.ownerId &&
          task.leaseExpiresAt &&
          +task.leaseExpiresAt > Date.now(),
      )
    )
      return false;

    // While recovered executors are still working, poll only their task rows.
    // Loading the conversation can require several pages for a single long turn.
    const activeTasks = tasks.filter((task) => unfinishedTurn(task.status));
    if (
      activeTasks.length &&
      activeTasks.every(
        (task) =>
          data.recoveringTaskIds.includes(task.id) &&
          manager?.taskContexts.has(task.id),
      )
    )
      return false;

    const history = await readTurnPage(this.memory, {
      threadId: id,
      resourceId: thread.resourceId,
    });
    const user = [...history.messages]
      .reverse()
      .find((message) => message.role === 'user');
    const last = user?.metadata as
      { createdBy?: string; chatSettings?: ChatSettings } | undefined;
    const pending = data.restartInput;
    const missingInput =
      pending &&
      !history.messages.some((message) => message.id === pending.input.id) &&
      (!data.activeId ||
        !user ||
        !pending.input.createdAt ||
        new Date(pending.input.createdAt) >=
          new Date(
            String((user.metadata as { createdAt?: string })?.createdAt),
          ));
    const personal = !groupChatThreadBinding(thread.metadata)
      ? threadScope(thread.resourceId).userId
      : undefined;
    const completion = !unfinishedTurn(data.status)
      ? (tasks
          .filter(
            (task) => task.status === 'completed' || task.status === 'failed',
          )
          .sort((a, b) => +b.createdAt - +a.createdAt)[0]?.metadata
          ?.chatOrigin as typeof data.runOrigin)
      : null;
    const author =
      completion?.userId ??
      (missingInput
        ? pending.userId
        : (data.runOrigin?.userId ?? last?.createdBy)) ??
      personal ??
      pending?.userId;
    const settings = completion?.settings ??
      (missingInput
        ? pending.input
        : (data.runOrigin?.settings ?? last?.chatSettings)) ?? {
        agentId:
          typeof thread.metadata?.agentId === 'string'
            ? thread.metadata.agentId
            : null,
        model:
          typeof thread.metadata?.model === 'string'
            ? thread.metadata.model
            : null,
        reasoningEffort: data.reasoningEffort,
      };
    const open = async (actor: string | undefined, selected: ChatSettings) => {
      if (!actor || !(await recovery.userEnabled(actor)))
        throw new ThreadError('FORBIDDEN', 403);
      await this.accessible(actor, id);
      const binding = groupChatThreadBinding(thread.metadata);
      if (binding)
        await this.runner.assertGroupChatRun?.(actor, thread, selected);
      await this.runner.validate(
        actor,
        selected,
        threadScope(thread.resourceId).projectId,
        binding?.role,
      );
      const runtime = await this.runtime(actor, id);
      return {
        runtime,
        session: await this.session(runtime, selected, 'recover', actor),
      };
    };
    if (manager && tasks.length) {
      // Persist a receipt before dispatch so even a second crash after task
      // completion will reconcile its result before waking the model.
      const ids = tasks.map((task) => task.id);
      if (ids.some((taskId) => !data.recoveringTaskIds.includes(taskId))) {
        await this.memory.updateThread({
          id,
          title: thread.title,
          metadata: { recoveringTaskIds: ids, recoveringTasks: true },
        });
        const cached = this.runtimes.get(id);
        if (cached) {
          cached.data.recoveringTasks = true;
          cached.data.recoveringTaskIds = ids;
        }
      }
      const waiting = await restartThreadTasks(manager, tasks, async (task) => {
        const origin = task.metadata?.chatOrigin as
          { userId?: string; settings?: ChatSettings } | undefined;
        // Older private tasks can use their resource owner. Shared tasks require
        // a recorded dispatch author, since a later turn may belong to another user.
        const actor = origin?.userId ?? personal;
        const selected: ChatSettings = {
          agentId: task.agentId,
          model: origin?.settings?.model ?? settings.model,
          reasoningEffort:
            origin?.settings?.reasoningEffort ?? settings.reasoningEffort,
        };
        if (!actor) throw new ThreadError('FORBIDDEN', 403);
        const { session } = await open(actor, selected);
        if (!session.recoverTask) throw new Error('后台任务执行器不可用');
        return session.recoverTask(task, selected, actor);
      });
      if (waiting) return false;
      for (const task of tasks) {
        if (task.status !== 'suspended')
          await saveRecoveredTaskResult(this.memory, {
            ...task,
            threadId: id,
            resourceId: thread.resourceId,
          });
      }
    }
    const needsTurn =
      !this.runtimes.get(id)?.localRun &&
      (unfinishedTurn(data.status) ||
        ((data.recoveringTasks || tasks.length > 0) &&
          (data.status === 'success' || data.status === 'idle')));
    let runtime = this.runtimes.get(id);
    let status = data.status;
    let error = data.error;
    if (needsTurn) {
      try {
        if (
          data.toolInteractions.some((item) => !item.response) ||
          data.questionBatch
        ) {
          if (!author || !(await recovery.userEnabled(author)))
            throw new ThreadError('FORBIDDEN', 403);
          runtime = await this.runtime(author, id);
          status = runtime?.data.status ?? 'suspended';
        } else {
          if (!user && !missingInput) throw new ThreadError('RUN_INTERRUPTED');
          const opened = await open(author, settings);
          runtime = opened.runtime;
          const suspensions =
            (await opened.session.suspendedInteractions?.(data.activeId)) ?? [];
          if (suspensions.length) {
            runtime.data.toolInteractions.push(
              ...suspensions.map((item) => ({
                ...item,
                settings,
                turnId: user?.id,
              })),
            );
            status = 'suspended';
          } else {
            if (missingInput)
              await opened.session.send(pending.input, pending.webhook);
            else await opened.session.retry(settings, author);
            if (pending && !runtime.data.acceptedIds.includes(pending.input.id))
              runtime.data.acceptedIds = [
                ...runtime.data.acceptedIds,
                pending.input.id,
              ].slice(-200);
            runtime.localRun = true;
            status = 'pending';
          }
          error = null;
        }
      } catch (cause) {
        status = 'failed';
        error = threadErrorMessage(cause);
      }
    }
    const changes = {
      status,
      error,
      activeId: needsTurn ? null : data.activeId,
      recoveringTaskIds: [],
      recoveringTasks: false,
    };
    if (runtime) {
      Object.assign(runtime.data, changes);
      await this.save(runtime);
      this.publish(runtime);
      this.release(runtime);
    } else
      await this.memory.updateThread({
        id,
        title: thread.title,
        metadata: changes,
      });
    return true;
  }

  /** Replay only persisted Issue outboxes/interrupted runs, without opening a model session. */
  async recoverIssueThread(userId: string, id: string) {
    const thread = await this.accessible(userId, id);
    if (typeof thread.metadata?.issueId !== 'number') return;
    const data = dataOf(thread);
    const execution = thread.metadata
      ?.issueExecution as Runtime['issueExecution'];
    if (
      data.activeId ||
      data.status === 'pending' ||
      data.status === 'running' ||
      (thread.metadata?.issueEvents as unknown[] | undefined)?.length ||
      (execution &&
        thread.metadata?.issueStatus !== `${execution.runId}:${data.status}`)
    )
      await this.scopeLocked(userId, id, () => this.runtime(userId, id));
  }

  createThread(
    userId: string,
    input: CreateThreadInput & { callerThreadId?: string },
    threadId?: string,
  ) {
    const { callerThreadId, cleanupAfterResult, ...settings } = input;
    if (cleanupAfterResult && !callerThreadId)
      throw new ThreadError('CALLER_THREAD_REQUIRED');
    const create = () =>
      this.create(userId, settings, {
        threadId,
        cleanupParentThreadId: cleanupAfterResult ? callerThreadId : undefined,
      });
    return input.projectId
      ? this.locked(`project:${input.projectId}`, create)
      : create();
  }

  createIssueThread(
    userId: string,
    input: CreateThreadInput,
    issueId: number,
    issueSourceThreadId?: string,
  ) {
    const create = () =>
      this.create(userId, input, { issueId, issueSourceThreadId });
    return input.projectId
      ? this.locked(`project:${input.projectId}`, create)
      : create();
  }

  /** Compensate only an uncommitted issue creation. Never exposed over RPC. */
  async discardIssueThread(id: string, issueId: number) {
    const thread = await this.memory.getThreadById({ threadId: id });
    if (thread?.metadata?.issueId !== issueId) return;
    await this.memory.deleteThread(id);
    this.navigation.refresh();
    if (
      !thread.resourceId?.startsWith('project:') &&
      typeof thread.metadata?.workspace === 'string'
    )
      await this.runner.removePersonalWorkspace?.(
        String(thread.metadata.createdBy),
        thread.metadata.workspace,
      );
  }

  private async create(
    userId: string,
    input: CreateThreadInput,
    {
      issueId,
      issueSourceThreadId,
      cleanupParentThreadId,
      threadId = nanoid(16),
    }: {
      issueId?: number;
      issueSourceThreadId?: string;
      cleanupParentThreadId?: string;
      threadId?: string;
    } = {},
  ) {
    if (input.plugin)
      await this.runner.assertPluginAccess?.(input.plugin, userId);
    if (input.projectId) await this.projectAccess(userId, input.projectId);
    input = {
      ...input,
      ...(await this.runner.resolveSettings?.(input, userId, input.projectId)),
    };
    if (input.model) await this.runner.validate(userId, input, input.projectId);
    const pluginWorkspace =
      input.usePluginWorkspace && input.plugin
        ? await this.runner.pluginWorkspace?.(input.plugin, userId)
        : undefined;
    const workspace =
      pluginWorkspace ??
      (await this.runner.createWorkspace(userId, input.projectId));
    const thread = await this.memory.createThread({
      threadId,
      resourceId: input.projectId
        ? `project:${input.projectId}`
        : `user:${userId}`,
      title: input.title ?? '',
      metadata: {
        model: input.model,
        agentId: input.agentId ?? null,
        createdBy: userId,
        ...(cleanupParentThreadId ? { cleanupParentThreadId } : {}),
        ...(input.plugin !== undefined ? { plugin: input.plugin } : {}),
        // Record the selected workspace, not merely the requested preference.
        ...(pluginWorkspace ? { workspacePlugin: input.plugin } : {}),
        workspace,
        ...initialData(),
        reasoningEffort: input.reasoningEffort,
        autoTitle: !input.title,
        ...(issueId ? { issueId } : {}),
        ...(issueId && issueSourceThreadId ? { issueSourceThreadId } : {}),
      },
    });
    const summary = this.summary(thread);
    this.navigation.publish(thread.resourceId!, {
      type: 'upsert',
      thread: summary,
    });
    return summary;
  }

  /** Only ordinary chats belonging to the exact channel scope are valid targets. */
  private channelTarget(
    thread: StorageThreadType,
    userId: string,
    projectId?: string,
    pluginId?: string,
  ) {
    return (
      thread.resourceId ===
        (projectId ? `project:${projectId}` : `user:${userId}`) &&
      (thread.metadata?.plugin ?? undefined) === pluginId &&
      isChatThread(thread) &&
      !thread.metadata?.automation &&
      !thread.metadata?.issueId
    );
  }

  async channelThreadOptions(
    userId: string,
    projectId?: string,
    pluginId?: string,
  ) {
    const threads = await this.listChatThreads(
      projectId ? `project:${projectId}` : `user:${userId}`,
    );
    return threads
      .filter((thread) =>
        this.channelTarget(thread, userId, projectId, pluginId),
      )
      .map(({ id, title }) => ({ id, title: title || id }));
  }

  async channelThread(
    userId: string,
    id: string,
    projectId?: string,
    pluginId?: string,
  ) {
    const thread = await this.memory.getThreadById({ threadId: id });
    if (!thread) return null;
    if (!this.channelTarget(thread, userId, projectId, pluginId))
      throw new ThreadError('FORBIDDEN', 403);
    if (isArchived(thread)) return null;
    return this.getThreadSummary(userId, id);
  }

  async listThreads(
    userId: string,
    page = 0,
    projectId?: string,
    perPage = 10,
    plugin?: string,
  ) {
    if (plugin) await this.runner.assertPluginAccess?.(plugin, userId);
    if (projectId) await this.projectAccess(userId, projectId);
    const threads = await this.listChatThreads(
      projectId ? `project:${projectId}` : `user:${userId}`,
    );
    if (!projectId && (await this.isSystemAdmin(userId))) {
      threads.push(...(await this.listChatThreads('system:automations')));
      threads.sort(
        (a, b) =>
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );
    }
    // Apply plugin filtering before pagination, within the authorized resource scope.
    const visible = threads.filter((thread) =>
      plugin === undefined
        ? typeof thread.metadata?.plugin !== 'string'
        : thread.metadata?.plugin === plugin,
    );
    const start = page * perPage;
    return {
      threads: await this.summaries(visible.slice(start, start + perPage)),
      page,
      hasMore: start + perPage < visible.length,
    };
  }

  /** Settings/status reads must not hydrate history or wait for a runtime lock. */
  async getThreadSummary(userId: string, id: string): Promise<ThreadSummary> {
    const thread = await this.accessible(userId, id);
    const runtime = this.runtimes.get(id);
    const active =
      !runtime &&
      (await this.activeBackgroundThreadIds(thread.resourceId, id)).has(id);
    return this.summary(thread, runtime, active);
  }

  getThread(userId: string, id: string) {
    return this.scopeLocked(userId, id, async () => {
      const snapshot = this.snapshot(
        await this.runtime(userId, id, 'messages'),
      );
      // Live runtimes can hold complete turns with thousands of tool messages.
      // Limit the response without trimming state used by streams and details.
      return { ...snapshot, messages: snapshot.messages.slice(-PAGE_SIZE) };
    });
  }

  /** Public reads share the same lightweight projection as the chat stream. */
  getThreadOverview(userId: string, id: string, callerThreadId?: string) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      return this.readOverview(userId, runtime, callerThreadId);
    });
  }

  private async readOverview(
    userId: string,
    runtime: Runtime,
    callerThreadId?: string,
  ): Promise<ChatTurnSnapshot & { resultReceipt?: ThreadResultReceipt }> {
    await this.hydrateTurnHistory(runtime);
    const thread = await this.accessible(userId, runtime.thread.id);
    const snapshot = this.turnSnapshot(runtime, this.snapshot(runtime), true);
    const latest = snapshot.turns.at(-1);
    if (
      ownsResultCleanup(thread, userId, callerThreadId) &&
      snapshot.thread.status === 'success' &&
      !snapshot.canContinue &&
      !snapshot.thread.queueCount &&
      !snapshot.thread.queue?.length &&
      !snapshot.toolInteractions?.length &&
      (!snapshot.goal || snapshot.goal.status === 'done') &&
      !runtime.backgroundTasks.some(isBackgroundTaskActive) &&
      !this.hasRunningCommands(runtime) &&
      latest?.user &&
      latest.assistant?.parts.some(
        (part) => part.type === 'text' && part.text.trim(),
      )
    )
      return {
        ...snapshot,
        resultReceipt: { turnId: latest.id, revision: latest.revision },
      };
    return snapshot;
  }

  private summarizeTurn(
    threadId: string,
    turn: ChatTurn,
    cursor?: string,
    interactions: readonly ToolInteraction[] = [],
    batch?: QuestionBatch | null,
  ) {
    const summary = summarizeTurn(turn, cursor, {
      threadId,
      forceRender: this.runner.isToolForceRendered,
      toolDisplay: this.runner.toolDisplay,
      askUserResponses: questionResponses(turn.id, interactions, batch),
    });
    return {
      ...summary,
      user: projectUserMedia(summary.user, threadId, turn.id, cursor),
    };
  }

  /** Validate provenance without opening a session or accepting public metadata. */
  async getIssueSourceThread(userId: string, id: string, projectId?: string) {
    const thread = await this.accessible(userId, id);
    if (
      !groupChatThreadBinding(thread.metadata) ||
      threadScope(thread.resourceId).projectId !== projectId
    )
      throw new ThreadError('FORBIDDEN', 403);
    return thread.id;
  }

  private browserBusy(id: string) {
    const runtime = this.runtimes.get(id);
    return (
      !!runtime &&
      (this.busy(runtime) ||
        runtime.backgroundTasks.some(isBackgroundTaskActive))
    );
  }

  async listBrowsers(userId: string): Promise<BrowserSummary[]> {
    const result: BrowserSummary[] = [];
    for (const [threadId, browser] of this.runner.browsers?.entries(userId) ??
      []) {
      if (!browser.isRunning()) continue;
      try {
        const thread = await this.accessible(userId, threadId);
        const state = await browser.state();
        if (state.status !== 'ready') continue;
        result.push({
          threadId,
          tabCount: state.tabs.length,
          title: thread.title ?? '',
          projectId: threadScope(thread.resourceId).projectId ?? null,
          url: state.url,
          busy: this.browserBusy(threadId),
        });
      } catch (error) {
        if (
          !(error instanceof ThreadError) ||
          ![403, 404].includes(error.status)
        )
          throw error;
      }
    }
    return result;
  }

  async getBrowserState(userId: string, id: string): Promise<BrowserState> {
    await this.accessible(userId, id);
    return {
      ...((await this.runner.browsers?.get(id, userId)?.state()) ??
        emptyBrowserState),
      busy: this.browserBusy(id),
    };
  }

  async subscribeBrowser(
    userId: string,
    id: string,
    send: (event: BrowserEvent) => void,
    videoActive?: () => boolean,
  ) {
    await this.accessible(userId, id);
    if (!this.runner.browsers) {
      send({ type: 'state', state: emptyBrowserState });
      return () => {};
    }
    return this.runner.browsers.subscribe(
      id,
      userId,
      (event) =>
        send(
          event.type === 'state'
            ? {
                ...event,
                state: { ...event.state, busy: this.browserBusy(id) },
              }
            : event,
        ),
      videoActive,
    );
  }

  async browserAction(
    userId: string,
    id: string,
    action: BrowserAction,
    signal?: AbortSignal,
  ) {
    const perform = async () => {
      if (signal?.aborted) return;
      let browser = this.runner.browsers?.get(id, userId);
      if (!browser && action.kind === 'navigate' && this.runner.browsers) {
        const thread = await this.accessible(userId, id);
        browser = this.runner.browsers.acquire(
          id,
          userId,
          threadScope(thread.resourceId).projectId,
        );
      }
      if (!browser) throw new ThreadError('BROWSER_NOT_RUNNING', 409);
      try {
        await browser.action(action, signal);
        if (action.kind === 'close' && !this.runtimes.get(id)?.session)
          await this.runner.browsers?.releaseInactive(id);
      } catch (error) {
        if (error instanceof ThreadError) throw error;
        throw new ThreadError('BROWSER_ACTION_FAILED', 502);
      }
    };
    // Browser shutdown may need to interrupt a stuck CDP action. It must neither
    // wait for nor hold the chat/project lock used by room reads and Agent work.
    if (action.kind === 'close') {
      await this.accessible(userId, id);
      return perform();
    }
    return this.scopeLocked(userId, id, perform);
  }

  async listArchivedThreads(userId: string) {
    const threads = await this.listChatThreads(`user:${userId}`, true);
    if (await this.isSystemAdmin(userId))
      threads.push(...(await this.listChatThreads('system:automations', true)));
    return threads
      .map((thread) => this.summary(thread))
      .sort(
        (a, b) =>
          b.archivedAt!.localeCompare(a.archivedAt!) ||
          b.id.localeCompare(a.id),
      );
  }

  restoreThread(userId: string, id: string) {
    return this.locked(id, async () => {
      const thread = await this.archivedPersonalThread(userId, id);
      const restored = await this.memory.updateThread({
        id,
        title: thread.title,
        metadata: {
          archivedAt: null,
          ...(thread.metadata?.cleanupParentThreadId
            ? { cleanupParentThreadId: null }
            : {}),
        },
      });
      const summary = this.summary(restored);
      this.navigation.publish(thread.resourceId!, {
        type: 'upsert',
        thread: summary,
      });
      return summary;
    });
  }

  private async archivedPersonalThread(userId: string, id: string) {
    const thread = await this.accessible(userId, id, true);
    if (
      (thread.resourceId !== `user:${userId}` &&
        !(
          thread.resourceId === 'system:automations' &&
          (await this.isSystemAdmin(userId))
        )) ||
      !isChatThread(thread)
    )
      throw new ThreadError('THREAD_NOT_FOUND', 404);
    if (!isArchived(thread)) throw new ThreadError('THREAD_NOT_ARCHIVED', 409);
    return thread;
  }

  deleteArchivedThread(userId: string, id: string) {
    return this.locked(id, async () => {
      const thread = await this.archivedPersonalThread(userId, id);
      await this.assertNoBackgroundTasks(thread);
      const directory = thread.metadata?.workspace;
      if (typeof directory !== 'string' || !directory)
        throw new ThreadError('WORKSPACE_UNAVAILABLE', 409);
      // Plugin storage is shared and outlives individual conversations.
      if (!thread.metadata?.workspacePlugin) {
        if (!this.runner.removePersonalWorkspace)
          throw new ThreadError('WORKSPACE_UNAVAILABLE', 409);
        // Keep the archive available for retry if filesystem cleanup fails.
        await this.runner.removePersonalWorkspace(
          thread.resourceId === 'system:automations' ? 'system' : userId,
          directory,
        );
      }
      await this.memory.deleteThread(id);
      this.navigation.publish(thread.resourceId!, {
        type: 'remove',
        id,
        projectId: null,
      });
    });
  }

  async workspaceDirectory(userId: string, id: string) {
    const thread = await this.accessible(userId, id);
    const path = thread.metadata?.workspace;
    if (typeof path !== 'string' || !path)
      throw new ThreadError('WORKSPACE_UNAVAILABLE', 404);
    return path;
  }

  async resolveWorkspaceFile(userId: string, id: string, path: string) {
    const thread = await this.accessible(userId, id);
    validateFileReference(path);
    const directory = await this.workspaceDirectory(userId, id);
    const target = await this.withWorkspaceFiles(userId, id, (root) =>
      resolveFileReference(root, path, directory, 'thread'),
    );
    if (target) return target;
    if (
      threadScope(thread.resourceId).type === 'user' &&
      !(
        thread.metadata?.workspacePlugin &&
        groupChatThreadBinding(thread.metadata)
      ) &&
      this.runner.personalSharedDirectory
    ) {
      const shared = await this.withWorkspaceFiles(
        userId,
        id,
        (root) => resolveFileReference(root, path, directory, 'shared'),
        'shared',
      );
      if (shared) return shared;
    }
    throw new ThreadError('FILE_OUTSIDE_WORKSPACE', 403);
  }

  /** Resolve asset access from an authorized thread, never a client resource ID. */
  async assetScope(userId: string, id: string) {
    const thread = await this.accessible(userId, id);
    const { projectId } = threadScope(thread.resourceId);
    const room = groupChatThreadBinding(thread.metadata);
    let threads = [thread];
    if (projectId || room) {
      const result = await this.memory.listThreads({
        filter: { resourceId: thread.resourceId },
        page: 0,
        perPage: false,
        orderBy: { field: 'updatedAt', direction: 'DESC' },
      });
      threads = result.threads.filter(
        (item) =>
          !isArchived(item) &&
          ((projectId && isChatThread(item)) ||
            (room &&
              groupChatThreadBinding(item.metadata)?.roomId === room.roomId)),
      );
    }
    return {
      resourceId: thread.resourceId,
      threadIds: threads.map((item) => item.id),
    };
  }

  async withWorkspaceFiles<T>(
    userId: string,
    id: string,
    action: (root: string | WorkspaceFilesystem) => Promise<T>,
    scope: FileScope = 'thread',
  ) {
    const thread = await this.accessible(userId, id);
    const { type, projectId, userId: ownerId } = threadScope(thread.resourceId);
    if (scope === 'shared') {
      if (
        thread.metadata?.workspacePlugin &&
        groupChatThreadBinding(thread.metadata)
      )
        throw new ThreadError('FILE_FORBIDDEN', 403);
      if (type !== 'user' || !ownerId)
        throw new ThreadError('FILE_FORBIDDEN', 403);
      return this.locked(id, async () => {
        await this.accessible(userId, id);
        if (!this.runner.personalSharedDirectory)
          throw new ThreadError('WORKSPACE_UNAVAILABLE', 404);
        return action(await this.runner.personalSharedDirectory(ownerId));
      });
    }
    if (!projectId || thread.metadata?.workspacePlugin)
      return this.locked(id, async () =>
        action(await this.workspaceDirectory(userId, id)),
      );
    if (!this.runner.projectFilesystem)
      return action(await this.workspaceDirectory(userId, id));
    const filesystem = await this.runner.projectFilesystem(userId, projectId);
    try {
      await filesystem.init?.();
      return await action(filesystem);
    } finally {
      await filesystem.destroy?.();
    }
  }

  async listSkills(
    userId: string,
    scope: { threadId?: string; projectId?: string } = {},
  ): Promise<ChatSkill[]> {
    let projectId = scope.projectId;
    if (scope.threadId) {
      const thread = await this.accessible(userId, scope.threadId);
      projectId = threadScope(thread.resourceId).projectId;
    } else if (projectId) {
      await this.projectAccess(userId, projectId);
    }
    const skills = (await this.runner.listSkills?.(userId, projectId)) ?? [];
    // Membership or ownership can change while the filesystem is being read.
    if (scope.threadId) await this.accessible(userId, scope.threadId);
    else if (projectId) await this.projectAccess(userId, projectId);
    return skills;
  }

  async history(
    userId: string,
    id: string,
    page = 0,
    anchor = new Date().toISOString(),
  ): Promise<MessagePage<UIMessage>> {
    const thread = await this.accessible(userId, id);
    const result = await this.memory.recall({
      threadId: id,
      resourceId: thread.resourceId,
      page,
      perPage: PAGE_SIZE,
      includeTotal: false,
      hideSignals: false,
      filter: { dateRange: { end: new Date(anchor) } },
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });
    const ordered = [...result.messages].sort(
      (a, b) =>
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
    return {
      messages: threadMessages(ordered),
      hasMore: result.hasMore,
      page,
      anchor,
    };
  }

  async turnHistory(
    userId: string,
    id: string,
    cursor?: string,
  ): Promise<ChatTurnPage> {
    const thread = await this.accessible(userId, id);
    const page = await readTurnPage(
      this.memory,
      { threadId: id, resourceId: thread.resourceId },
      cursor,
    );
    await this.accessible(userId, id);
    const { toolInteractions, questionBatch } = dataOf(thread);
    return {
      turns: groupTurns(page.messages).map((turn) =>
        this.summarizeTurn(
          id,
          turn,
          page.locators.get(turn.id),
          toolInteractions,
          questionBatch,
        ),
      ),
      cursor: page.cursor,
      hasMore: page.hasMore,
    };
  }

  async turnDetail(
    userId: string,
    id: string,
    turnId: string,
    cursor?: string,
  ): Promise<ChatTurnDetail> {
    const messages = await this.readTurnMessages(userId, id, turnId, cursor);
    return {
      id: turnId,
      messages,
      revision: summarizeTurn({ id: turnId, messages }).revision,
    };
  }

  async toolDetail(
    userId: string,
    id: string,
    turnId: string,
    toolCallId: string,
    cursor?: string,
  ): Promise<ChatToolDetail> {
    const messages = await this.readTurnMessages(userId, id, turnId, cursor);
    const part = findToolCall(messages, toolCallId);
    if (!part) throw new ThreadError('TOOL_CALL_NOT_FOUND', 404);
    return part;
  }

  async taskDetail(
    userId: string,
    id: string,
    kind: 'command' | 'background',
    taskId: string,
  ) {
    const thread = await this.accessible(userId, id);
    const runtime = this.runtimes.get(id);
    if (kind === 'command') {
      const command = runtime?.session?.commands
        ?.list()
        .find((item) => String(item.sessionId) === taskId);
      if (!command) throw new ThreadError('COMMAND_SESSION_NOT_FOUND', 404);
      return command;
    }
    const live = runtime?.backgroundTasks.find((item) => item.id === taskId);
    if (live) return live;
    const task = await this.backgroundTaskManager?.getTask(taskId);
    if (!task || task.threadId !== id || task.resourceId !== thread.resourceId)
      throw new ThreadError('BACKGROUND_TASK_NOT_FOUND', 404);
    await this.accessible(userId, id);
    return summarizeBackgroundTask(task);
  }

  async getTurnMedia(
    userId: string,
    id: string,
    turnId: string,
    locator: ThreadMediaLocator,
    cursor?: string,
  ) {
    return readThreadMedia(
      await this.readTurnMessages(userId, id, turnId, cursor),
      locator,
    );
  }

  private async readTurnMessages(
    userId: string,
    id: string,
    turnId: string,
    cursor?: string,
  ): Promise<UIMessage[]> {
    const thread = await this.accessible(userId, id);
    const scope = { threadId: id, resourceId: thread.resourceId };
    const runtime = this.runtimes.get(id);
    const live = groupTurns(runtime?.messages ?? []).find(
      (turn) => turn.id === turnId && turn.id !== runtime?.partialTurnId,
    );
    // A bounded get snapshot can start in the middle of a turn. Recover its
    // complete persisted history before overlaying unsaved live messages.
    let messages = runtime?.turnHistoryCurrent ? live?.messages : undefined;
    if (!messages && cursor)
      messages = await readTurnDetail(this.memory, scope, turnId, cursor);
    // A newly streamed turn has no stored locator yet. Recover after runtime expiry.
    if (!messages) {
      let before: string | undefined;
      do {
        const page = await readTurnPage(this.memory, scope, before);
        messages = groupTurns(page.messages).find(
          (turn) => turn.id === turnId,
        )?.messages;
        before = page.cursor ?? undefined;
      } while (!messages && before);
    }
    if (live && messages !== live.messages)
      messages = messages
        ? mergeThreadMessages(messages, live.messages)
        : live.messages;
    if (!messages) throw new ThreadError('TURN_NOT_FOUND', 404);
    await this.accessible(userId, id);
    return messages;
  }

  updateThread(
    userId: string,
    id: string,
    input: Partial<ChatSettings> & { title?: string },
  ) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      await this.manageable(userId, runtime.thread);
      if (input.model || input.agentId)
        await this.runner.validate(
          userId,
          {
            model:
              input.model ??
              (typeof runtime.thread.metadata?.model === 'string'
                ? runtime.thread.metadata.model
                : null),
            agentId:
              input.agentId ??
              (typeof runtime.thread.metadata?.agentId === 'string'
                ? runtime.thread.metadata.agentId
                : null),
            reasoningEffort:
              input.reasoningEffort ?? runtime.data.reasoningEffort,
          },
          threadScope(runtime.thread.resourceId).projectId,
        );
      if (input.title !== undefined) {
        runtime.thread.title = input.title;
        runtime.data.autoTitle = false;
        runtime.titleGeneration = undefined;
      }
      if (input.model !== undefined)
        runtime.thread.metadata = {
          ...runtime.thread.metadata,
          model: input.model,
        };
      if (input.agentId !== undefined)
        runtime.thread.metadata = {
          ...runtime.thread.metadata,
          agentId: input.agentId,
        };
      if (input.reasoningEffort)
        runtime.data.reasoningEffort = input.reasoningEffort;
      await this.save(runtime);
      this.publish(runtime);
      return this.summary(runtime.thread, runtime);
    });
  }

  async runPluginMessage(
    userId: string,
    threadId: string,
    messageId: string,
    prompt: string,
  ) {
    const thread = await this.accessible(userId, threadId);
    const settings = this.summary(thread, this.runtimes.get(threadId));
    await this.runInput(
      userId,
      threadId,
      {
        id: messageId,
        agentId: settings.agentId,
        model: settings.model,
        reasoningEffort: settings.reasoningEffort,
        createdBy: userId,
        isImmediate: false,
        parts: [{ type: 'text', text: prompt }],
      },
      !!groupChatThreadBinding(thread.metadata),
    );
  }

  run(
    userId: string,
    id: string,
    input: RunInput,
    webhook?: ChannelWebhookEvent,
  ) {
    return this.runInput(userId, id, input, false, webhook);
  }

  runGroupChat(
    userId: string,
    id: string,
    input: RunInput,
    webhook?: ChannelWebhookEvent,
  ) {
    return this.runInput(userId, id, input, true, webhook);
  }

  private runInput(
    userId: string,
    id: string,
    input: RunInput,
    roomRun: boolean,
    webhook?: ChannelWebhookEvent,
  ) {
    return this.scopeLocked(userId, id, async () => {
      if (this.closing) throw new ThreadError('SERVER_STOPPING', 503);
      const runtime = await this.runtime(userId, id);
      if (!!groupChatThreadBinding(runtime.thread.metadata) !== roomRun)
        throw new ThreadError('FORBIDDEN', 403);
      if (roomRun)
        await this.runner.assertGroupChatRun?.(userId, runtime.thread, input);
      if (runtime.data.acceptedIds.includes(input.id))
        return this.summary(runtime.thread, runtime);
      input = {
        ...input,
        ...(await this.runner.resolveSettings?.(
          input,
          userId,
          threadScope(runtime.thread.resourceId).projectId,
          groupChatThreadBinding(runtime.thread.metadata)?.role,
        )),
      };
      if (runtime.data.toolInteractions.some((item) => !item.response))
        throw new ThreadError('TOOL_RESPONSE_REQUIRED', 409);
      await this.runner.validate(
        userId,
        input,
        threadScope(runtime.thread.resourceId).projectId,
        groupChatThreadBinding(runtime.thread.metadata)?.role,
      );
      if (
        this.recovery &&
        unfinishedTurn(runtime.data.status) &&
        !runtime.localRun
      )
        throw new ThreadError('THREAD_BUSY', 409);
      const session = await this.session(runtime, input, true, userId);
      const previous = structuredClone(runtime.data);
      const previousIssueExecution = runtime.issueExecution;
      if (!this.busy(runtime)) {
        runtime.data.status = 'pending';
        if (this.recovery) {
          input = {
            ...input,
            createdBy: userId,
            createdAt: input.createdAt ?? new Date().toISOString(),
          };
          runtime.data.restartInput = { userId, input, webhook };
          runtime.data.runOrigin = {
            userId,
            settings: {
              agentId: input.agentId,
              model: input.model,
              reasoningEffort: input.reasoningEffort,
            },
          };
        }
        if (typeof runtime.thread.metadata?.issueId === 'number')
          runtime.issueExecution = { runId: input.id, result: '' };
      }
      runtime.data.error = null;
      try {
        if (this.recovery && !unfinishedTurn(previous.status))
          await this.save(runtime);
        await session.send(input, webhook);
        runtime.localRun = true;
      } catch (error) {
        runtime.data = previous;
        runtime.issueExecution = previousIssueExecution;
        if (this.recovery) await this.save(runtime);
        throw error;
      }
      runtime.data.acceptedIds = [...runtime.data.acceptedIds, input.id].slice(
        -200,
      );
      runtime.data.reasoningEffort = input.reasoningEffort;
      runtime.thread.metadata = {
        ...runtime.thread.metadata,
        model: input.model,
        agentId: input.agentId ?? null,
      };
      const generateTitle = runtime.data.autoTitle;
      if (generateTitle) {
        runtime.thread.title = messageText(input)
          .replace(/\s+/g, ' ')
          .slice(0, 80);
        runtime.data.autoTitle = false;
      }
      await this.save(runtime);
      this.publish(runtime);
      if (generateTitle) void this.generateTitle(runtime, session, input);
      return this.summary(runtime.thread, runtime);
    });
  }

  private async generateTitle(
    runtime: Runtime,
    session: ChatSession,
    input: RunInput,
  ) {
    const generation = Symbol();
    runtime.titleGeneration = generation;
    try {
      // Do not hold the thread lock while waiting for the title model.
      const title = (await session.generateTitle(input))
        ?.replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
      if (!title) return;
      await this.locked(runtime.thread.id, async () => {
        if (
          this.closing ||
          this.runtimes.get(runtime.thread.id) !== runtime ||
          runtime.titleGeneration !== generation
        )
          return;
        const previous = runtime.thread.title;
        runtime.thread.title = title;
        try {
          await this.save(runtime);
        } catch (error) {
          runtime.thread.title = previous;
          throw error;
        }
        this.publish(runtime);
      });
    } catch (error) {
      // A failed title must never change the chat's status or interrupt its stream.
      console.error('Thread title generation failed', error);
    } finally {
      if (runtime.titleGeneration === generation)
        runtime.titleGeneration = undefined;
    }
  }

  compact(userId: string, id: string) {
    return this.scopeLocked(userId, id, async () => {
      if (this.closing) throw new ThreadError('SERVER_STOPPING', 503);
      const runtime = await this.runtime(userId, id);
      if (groupChatThreadBinding(runtime.thread.metadata))
        throw new ThreadError('FORBIDDEN', 403);
      if (
        this.busy(runtime) ||
        runtime.data.status === 'suspended' ||
        runtime.data.toolInteractions.some((item) => !item.response) ||
        runtime.backgroundTasks.some(isBackgroundTaskActive) ||
        (runtime.goal?.status === 'active' && !runtime.goal.waitingForUser) ||
        (Array.isArray(runtime.thread.metadata?.queue) &&
          runtime.thread.metadata.queue.length)
      )
        throw new ThreadError('COMPACTION_BUSY', 409);
      clearTimeout(runtime.expiry);
      try {
        const session = await this.session(
          runtime,
          {
            agentId:
              typeof runtime.thread.metadata?.agentId === 'string'
                ? runtime.thread.metadata.agentId
                : null,
            model:
              typeof runtime.thread.metadata?.model === 'string'
                ? runtime.thread.metadata.model
                : null,
            reasoningEffort: runtime.data.reasoningEffort,
          },
          false,
          userId,
        );
        return await session.compact();
      } finally {
        this.release(runtime);
      }
    });
  }

  clearGoal(userId: string, id: string) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      if (groupChatThreadBinding(runtime.thread.metadata))
        throw new ThreadError('FORBIDDEN', 403);
      const goal = await this.runner.getGoal?.(id);
      if (runtime.session) await runtime.session.clearGoal();
      else await this.runner.clearGoal?.(id);
      runtime.goal = null;
      if (goal?.status === 'active' && this.busy(runtime)) {
        runtime.data.questionBatch = null;
        runtime.data.status = 'canceled';
        runtime.data.activeId = null;
        runtime.activeMessageId = null;
      }
      await this.save(runtime);
      this.publish(runtime);
    });
  }

  respondToTool(
    userId: string,
    id: string,
    interactionId: string,
    raw: ToolResponse,
  ) {
    return this.scopeLocked(userId, id, async () => {
      if (this.closing) throw new ThreadError('SERVER_STOPPING', 503);
      const response = toolResponseSchema.parse(raw);
      const runtime = await this.runtime(userId, id);
      if (groupChatThreadBinding(runtime.thread.metadata))
        throw new ThreadError('FORBIDDEN', 403);
      if (runtime.data.acceptedIds.includes(response.id))
        return this.summary(runtime.thread, runtime);
      const interaction = runtime.data.toolInteractions.find(
        (item) => item.id === interactionId && !item.response,
      );
      if (!interaction) throw new ThreadError('TOOL_NOT_PENDING', 409);
      if (
        runtime.data.status === 'running' ||
        runtime.data.status === 'pending'
      )
        throw new ThreadError('THREAD_BUSY', 409);
      const batch = runtime.data.questionBatch;
      if (queuedQuestionAnswer(batch, interaction))
        throw new ThreadError('TOOL_NOT_PENDING', 409);
      await this.resumeTool(runtime, interaction, response, userId);
      if (
        batch?.runId === interaction.runId &&
        interaction.kind === 'approval' &&
        response.action === 'decline'
      ) {
        batch.answers = batch.answers.filter(
          (item) => item.toolCallId !== interaction.toolCallId,
        );
        if (!batch.answers.length) runtime.data.questionBatch = null;
      }
      await this.save(runtime);
      this.publish(runtime);
      return this.summary(runtime.thread, runtime);
    });
  }

  respondToQuestions(
    userId: string,
    id: string,
    interactionId: string,
    raw: AskUserAnswer[],
  ) {
    return this.scopeLocked(userId, id, async () => {
      if (this.closing) throw new ThreadError('SERVER_STOPPING', 503);
      const answers = askUserAnswerSchema.array().parse(raw);
      const runtime = await this.runtime(userId, id);
      if (groupChatThreadBinding(runtime.thread.metadata))
        throw new ThreadError('FORBIDDEN', 403);
      const anchor = runtime.data.toolInteractions.find(
        (item) => item.id === interactionId,
      );
      const first = answers.find(
        (answer) => answer.toolCallId === anchor?.toolCallId,
      );
      if (
        !anchor ||
        !first ||
        anchor.kind !== 'suspended' ||
        anchor.toolName !== 'ask_user'
      )
        throw new ThreadError('TOOL_NOT_PENDING', 409);
      if (anchor.response) {
        if (
          alreadyReceivedAnswers(
            anchor,
            answers,
            runtime.data.toolInteractions,
            runtime.data.questionBatch,
          )
        )
          return this.summary(runtime.thread, runtime);
        throw new ThreadError('TOOL_NOT_PENDING', 409);
      }
      if (runtime.data.status !== 'suspended' || runtime.data.questionBatch)
        throw new ThreadError('THREAD_BUSY', 409);
      const turn = groupTurns(runtime.messages).find(
        (turn) => turn.id === anchor.turnId,
      );
      if (!turn) throw new ThreadError('TOOL_NOT_PENDING', 409);
      validateQuestionAnswers(
        this.summarizeTurn(id, turn, undefined, runtime.data.toolInteractions),
        anchor,
        answers,
      );
      if (
        answers.some((answer) =>
          runtime.data.acceptedIds.includes(answer.response.id),
        )
      )
        throw new ThreadError('VALIDATION_ERROR', 400);
      await this.resumeTool(runtime, anchor, first.response, userId);
      const remaining = answers.filter((answer) => answer !== first);
      runtime.data.questionBatch = remaining.length
        ? { runId: anchor.runId, turnId: turn.id, userId, answers: remaining }
        : null;
      await this.save(runtime);
      this.publish(runtime);
      return this.summary(runtime.thread, runtime);
    });
  }

  private async resumeTool(
    runtime: Runtime,
    interaction: StoredInteraction,
    response: ToolResponse,
    userId: string,
  ) {
    validateToolResponse(interaction, response, userId);
    const session = await this.session(
      runtime,
      interaction.settings,
      false,
      userId,
    );
    await session.respond(interaction, response, interaction.settings);
    runtime.localRun = true;
    runtime.data.runOrigin = { userId, settings: interaction.settings };
    interaction.turnId ??= groupTurns(runtime.messages).at(-1)?.id;
    interaction.response = response;
    runtime.data.acceptedIds = [...runtime.data.acceptedIds, response.id].slice(
      -200,
    );
    runtime.data.status = 'pending';
    runtime.data.error = null;
  }

  /** Only a real ask_user suspension can consume its pre-submitted answer. */
  private async resumeNextQuestion(runtime: Runtime) {
    const batch = runtime.data.questionBatch;
    if (!batch || this.closing || runtime.data.status !== 'suspended') return;
    const pending = runtime.data.toolInteractions.find(
      (item) => !item.response && queuedQuestionAnswer(batch, item),
    );
    if (!pending) return;
    const answer = queuedQuestionAnswer(batch, pending)!;
    try {
      await this.accessible(batch.userId, runtime.thread.id);
      await this.resumeTool(runtime, pending, answer.response, batch.userId);
      batch.answers = batch.answers.filter((item) => item !== answer);
      if (!batch.answers.length) runtime.data.questionBatch = null;
    } catch (error) {
      // Reopen the outstanding questions for an explicit retry.
      runtime.data.questionBatch = null;
      runtime.data.error = threadErrorMessage(error);
    }
    await this.save(runtime);
  }

  private upsert(runtime: Runtime, message: UIMessage) {
    runtime.turnHistoryCurrent = false;
    const previous = new Map(runtime.messages.map((item) => [item.id, item]));
    // Session events are snapshots. Merging replaces parts without mutating
    // them, so the runtime and the pending broadcast can share the same value.
    runtime.messages = mergeThreadMessages(runtime.messages, [message]);
    const ids = new Set(runtime.messages.map((item) => item.id));
    for (const id of previous.keys()) {
      if (ids.has(id)) continue;
      runtime.changedMessages.delete(id);
      runtime.removedMessageIds.add(id);
    }
    for (const item of runtime.messages) {
      runtime.removedMessageIds.delete(item.id);
      if (previous.get(item.id) !== item)
        runtime.changedMessages.set(item.id, item);
      if (
        runtime.activeMessageId &&
        threadMessageSourceIds(item).includes(runtime.activeMessageId)
      )
        runtime.activeMessageId = item.id;
    }
  }

  stopSpeech(userId: string, id: string) {
    return this.scopeLocked(userId, id, async () => {
      await this.accessible(userId, id);
      this.runtimes.get(id)?.session?.speech?.stop();
    });
  }

  stopIssueThread(userId: string, id: string, actorThreadId?: string) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      if (typeof runtime.thread.metadata?.issueId !== 'number')
        throw new ThreadError('FORBIDDEN', 403);
      if (runtime.issueExecution)
        runtime.issueExecution.actorThreadId = actorThreadId;
      runtime.session?.clearQueue();
      runtime.session?.abort();
      if (runtime.session) await runtime.session.clearGoal();
      else await this.runner.clearGoal?.(id);
      runtime.goal = null;
      runtime.data.toolInteractions = [];
      runtime.data.questionBatch = null;
      for (const task of runtime.backgroundTasks.filter(isBackgroundTaskActive))
        await this.backgroundTaskManager?.cancel(task.id);
      for (const command of runtime.session?.commands?.list() ?? [])
        if (command.status !== 'exited')
          await runtime.session?.commands?.cleanup(command.sessionId);
      runtime.data.status = 'canceled';
      runtime.data.activeId = null;
      runtime.activeMessageId = null;
      await this.save(runtime);
      this.publish(runtime);
      return this.summary(runtime.thread, runtime);
    });
  }

  abort(userId: string, id: string, roomId?: string) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      if (groupChatThreadBinding(runtime.thread.metadata)?.roomId !== roomId)
        throw new ThreadError('FORBIDDEN', 403);
      const foreground = unfinishedTurn(runtime.data.status);
      const tasks =
        roomId && !foreground
          ? await listActiveBackgroundTasks(this.backgroundTaskManager, {
              resourceId: runtime.thread.resourceId,
              threadId: id,
            })
          : [];
      if (roomId) {
        if (!foreground && !tasks.length)
          throw new ThreadError('CONFLICT', 409);
        if (foreground && this.recovery && !runtime.localRun)
          throw new ThreadError('THREAD_BUSY', 409);
        runtime.rejectedRoomRunId = runtime.data.activeId ?? undefined;
        runtime.data.error = null;
      }
      runtime.session?.abort();
      for (const task of tasks) {
        await this.backgroundTaskManager!.cancel(task.id);
        await runtime.backgroundObserver?.refresh(task.id);
      }
      runtime.localRun = false;
      runtime.data.restartInput = null;
      runtime.data.questionBatch = null;
      runtime.data.status = 'canceled';
      runtime.data.activeId = null;
      runtime.activeMessageId = null;
      await this.save(runtime);
      this.publish(runtime);
      return this.summary(runtime.thread, runtime);
    });
  }

  cancelBackgroundTask(userId: string, id: string, taskId: string) {
    return this.scopeLocked(userId, id, async () => {
      const thread = await this.accessible(userId, id);
      const manager = this.backgroundTaskManager;
      if (!manager) throw new ThreadError('BACKGROUND_TASKS_UNAVAILABLE', 503);
      const task = await manager.getTask(taskId);
      if (
        !task ||
        task.threadId !== id ||
        task.resourceId !== thread.resourceId
      )
        throw new ThreadError('BACKGROUND_TASK_NOT_FOUND', 404);
      // Mastra cancellation aborts the tool and is idempotent for terminal tasks.
      await manager.cancel(taskId);
      const runtime = this.runtimes.get(id);
      if (runtime?.backgroundObserver) {
        try {
          await runtime.backgroundObserver.refresh(taskId);
        } catch (error) {
          this.backgroundFailed(runtime, error);
        }
      }
    });
  }

  async subscribeCommandOutput(
    userId: string,
    id: string,
    commandId: number | string,
    send: (frame: ThreadCommandOutput | null) => void,
    revoked?: () => void,
  ) {
    await this.accessible(userId, id);
    const runtime = this.runtimes.get(id);
    const commands = runtime?.session?.commands;
    if (
      !runtime ||
      !commands ||
      (typeof commandId === 'string' &&
        !runtime.backgroundTasks.some(
          (task) =>
            task.id === commandId &&
            (task.toolName === 'exec_command' || task.toolName === 'exec') &&
            isBackgroundTaskActive(task),
        ))
    ) {
      send(null);
      return () => {};
    }
    const detach = commands.subscribeOutput(commandId, send);
    // Project membership changes must also close the separate output feed.
    if (!threadScope(runtime.thread.resourceId).projectId) return detach;
    const observers = (runtime.commandObservers ??= new Map());
    const unsubscribe = () => {
      if (observers.delete(revoke)) detach();
    };
    const revoke = () => {
      unsubscribe();
      revoked?.();
    };
    observers.set(revoke, userId);
    return unsubscribe;
  }

  cleanupCommandSession(userId: string, id: string, sessionId: number) {
    return this.scopeLocked(userId, id, async () => {
      await this.accessible(userId, id);
      // Never open a new Workspace to clean up a stale or already released handle.
      const runtime = this.runtimes.get(id);
      await runtime?.session?.commands?.cleanup(sessionId);
      if (runtime) {
        this.publish(runtime);
        this.release(runtime);
      }
    });
  }

  retry(userId: string, id: string, settings?: ChatSettings, roomId?: string) {
    return this.continueFromHistory(userId, id, 'retry', settings, roomId);
  }

  continueRun(userId: string, id: string) {
    return this.continueFromHistory(userId, id, 'continue');
  }

  private continueFromHistory(
    userId: string,
    id: string,
    action: 'retry' | 'continue',
    selectedSettings?: ChatSettings,
    roomId?: string,
  ) {
    return this.scopeLocked(userId, id, async () => {
      if (this.closing) throw new ThreadError('SERVER_STOPPING', 503);
      const runtime = await this.runtime(userId, id);
      const binding = groupChatThreadBinding(runtime.thread.metadata);
      if (binding?.roomId !== roomId) throw new ThreadError('FORBIDDEN', 403);
      // A cached failure can outlive its foreground run while deferred tools are still working.
      const active = await this.activeBackgroundThreadIds(
        runtime.thread.resourceId,
        id,
      );
      if (active.has(id))
        throw new ThreadError(
          action === 'retry' ? 'RETRY_UNAVAILABLE' : 'CONTINUE_UNAVAILABLE',
          409,
        );
      if (binding && runtime.data.status !== 'failed')
        throw new ThreadError('RETRY_UNAVAILABLE', 409);
      if (
        this.busy(runtime) ||
        (action === 'retry' && !runtime.data.error && !binding)
      )
        return this.summary(runtime.thread, runtime);
      if (
        action === 'continue' &&
        !canContinueThread(
          runtime.messages,
          runtime.data,
          runtime.data.toolInteractions,
        )
      )
        throw new ThreadError('CONTINUE_UNAVAILABLE', 409);
      if (
        action === 'retry' &&
        (runtime.data.toolInteractions.some((item) => !item.response) ||
          !runtime.messages.some((message) => message.role === 'user'))
      )
        throw new ThreadError('RETRY_UNAVAILABLE', 409);
      const settings: ChatSettings = selectedSettings ?? {
        agentId:
          typeof runtime.thread.metadata?.agentId === 'string'
            ? runtime.thread.metadata.agentId
            : null,
        model:
          typeof runtime.thread.metadata?.model === 'string'
            ? runtime.thread.metadata.model
            : null,
        reasoningEffort: runtime.data.reasoningEffort,
      };
      if (binding)
        await this.runner.assertGroupChatRun?.(
          userId,
          runtime.thread,
          settings,
        );
      if (selectedSettings)
        await this.runner.validate(
          userId,
          settings,
          threadScope(runtime.thread.resourceId).projectId,
          binding?.role,
        );
      const session = await this.session(runtime, settings, true, userId);
      // The native retry starts a stream with no new input, preserving tool results.
      await session.retry(settings, binding ? userId : undefined);
      runtime.data.runOrigin = { userId, settings };
      runtime.localRun = true;
      runtime.thread.metadata = {
        ...runtime.thread.metadata,
        model: settings.model,
        agentId: settings.agentId ?? null,
      };
      runtime.data.reasoningEffort = settings.reasoningEffort;
      runtime.data.error = null;
      runtime.data.status = 'pending';
      await this.save(runtime);
      this.publish(runtime);
      return this.summary(runtime.thread, runtime);
    });
  }

  getQueued(userId: string, id: string, messageId: string) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      if (!runtime.session)
        throw new ThreadError('QUEUED_MESSAGE_NOT_FOUND', 409);
      return runtime.session.getQueued(messageId);
    });
  }

  updateQueued(
    userId: string,
    id: string,
    messageId: string,
    patch: UpdateQueuedMessage,
  ) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      if (groupChatThreadBinding(runtime.thread.metadata))
        throw new ThreadError('FORBIDDEN', 403);
      if (!runtime.session)
        throw new ThreadError('QUEUED_MESSAGE_NOT_FOUND', 409);
      await runtime.session.updateQueued(messageId, patch);
    });
  }

  moveQueued(
    userId: string,
    id: string,
    messageId: string,
    beforeId: string | null,
  ) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      if (groupChatThreadBinding(runtime.thread.metadata))
        throw new ThreadError('FORBIDDEN', 403);
      if (!runtime.session)
        throw new ThreadError('QUEUED_MESSAGE_NOT_FOUND', 409);
      await runtime.session.moveQueued(messageId, beforeId);
    });
  }

  cancelQueued(userId: string, id: string, messageId: string) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      if (groupChatThreadBinding(runtime.thread.metadata))
        throw new ThreadError('FORBIDDEN', 403);
      if (!runtime.session)
        throw new ThreadError('QUEUED_MESSAGE_NOT_FOUND', 409);
      runtime.session.cancelQueued(messageId);
    });
  }

  clearQueue(userId: string, id: string) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      if (groupChatThreadBinding(runtime.thread.metadata))
        throw new ThreadError('FORBIDDEN', 403);
      runtime.session?.clearQueue();
      this.publish(runtime);
      return this.summary(runtime.thread, runtime);
    });
  }

  private async hydrateTurnHistory(runtime: Runtime) {
    if (runtime.turnHistoryCurrent) return;
    // Reconnect/public overview reads must start at complete user turns.
    const page = await readTurnPage(this.memory, {
      threadId: runtime.thread.id,
      resourceId: runtime.thread.resourceId,
    });
    const turns = groupTurns(
      mergeThreadMessages(page.messages, runtime.messages),
    );
    const visible = turns.slice(-TURN_PAGE_SIZE);
    runtime.messages = visible.flatMap((turn) => turn.messages);
    runtime.turnLocators = new Map([...runtime.turnLocators, ...page.locators]);
    runtime.historyCursor =
      turns.length > visible.length
        ? (runtime.turnLocators.get(visible[0]!.id) ?? page.cursor)
        : page.cursor;
    runtime.turnHistoryCurrent = true;
    runtime.partialTurnId = undefined;
  }

  subscribe(
    userId: string,
    id: string,
    listener: (snapshot: ThreadSnapshot<UIMessage>, initial: boolean) => void,
    revoked?: (code?: string) => void,
    speech?: (event: SpeechEvent) => void | Promise<void>,
    turnListener?: (snapshot: ChatTurnSnapshot, initial: boolean) => void,
  ) {
    return this.scopeLocked(userId, id, async () => {
      const runtime = await this.runtime(userId, id);
      if (turnListener) await this.hydrateTurnHistory(runtime);
      clearTimeout(runtime.expiry);
      const subscription: Subscription = {
        userId,
        listener,
        turnListener,
        revoked,
        speech,
        active: true,
        pending: Promise.resolve(),
      };
      runtime.listeners.add(subscription);
      await this.deliver(runtime, subscription, this.snapshot(runtime), true);
      return () => {
        subscription.active = false;
        runtime.listeners.delete(subscription);
        this.release(runtime);
      };
    });
  }

  deleteThread(
    userId: string,
    id: string,
    received?: {
      callerThreadId?: string;
      receipt: ThreadResultReceipt;
    },
  ) {
    return this.scopeLocked(
      userId,
      id,
      async () => {
        const thread = await this.accessible(userId, id, true);
        await this.manageable(userId, thread);
        if (
          received &&
          !ownsResultCleanup(thread, userId, received.callerThreadId)
        )
          throw new ThreadError('FORBIDDEN', 403);
        if (typeof thread.metadata?.issueId === 'number')
          throw new ThreadError('ISSUE_THREAD_REQUIRED', 409);
        // Repeating an old DELETE request must never permanently delete an archive.
        if (isArchived(thread)) return;
        const runtime = await this.runtime(userId, id);
        if (received) {
          // A new run or a changed answer between GET and acknowledgement must survive.
          const { resultReceipt } = await this.readOverview(
            userId,
            runtime,
            received.callerThreadId,
          );
          if (
            !resultReceipt ||
            resultReceipt.turnId !== received.receipt.turnId ||
            resultReceipt.revision !== received.receipt.revision
          )
            throw new ThreadError('THREAD_RESULT_CHANGED', 409);
        }
        await this.assertNoBackgroundTasks(thread);
        if (
          this.busy(runtime) ||
          runtime.backgroundTasks.some(isBackgroundTaskActive) ||
          runtime.queueCount
        )
          throw new ThreadError('THREAD_BUSY', 409);
        if (runtime) {
          clearTimeout(runtime.expiry);
          clearTimeout(runtime.broadcast);
        }
        await runtime.backgroundObserver?.stop();
        await runtime.session?.close();
        runtime.session = undefined;
        await this.runner.browsers?.remove(id);
        const { projectId } = threadScope(thread.resourceId);
        if (projectId) await this.memory.deleteThread(id);
        else
          runtime.thread = await this.memory.updateThread({
            id,
            title: thread.title,
            metadata: { archivedAt: new Date().toISOString() },
          });
        this.navigation.publish(thread.resourceId!, {
          type: 'remove',
          id,
          projectId: projectId ?? null,
          ...(!projectId
            ? { archivedThread: this.summary(runtime.thread) }
            : {}),
        });
        for (const subscription of runtime.listeners) {
          subscription.active = false;
          subscription.revoked?.('THREAD_NOT_FOUND');
        }
        runtime.listeners.clear();
        this.runtimes.delete(id);
        await this.recovery?.ownership.release(id);
      },
      true,
    );
  }

  private async assertNoBackgroundTasks(thread: StorageThreadType) {
    const runtime = this.runtimes.get(thread.id);
    if (runtime && this.hasRunningCommands(runtime))
      throw new ThreadError('THREAD_BUSY', 409);
    const activeTasks = await this.backgroundTaskManager?.listTasks({
      threadId: thread.id,
      resourceId: thread.resourceId!,
      status: ['pending', 'running', 'suspended'],
      perPage: 1,
    });
    if (activeTasks?.tasks.length) throw new ThreadError('THREAD_BUSY', 409);
  }

  invalidateProject(projectId: string, userId?: string) {
    this.refreshNavigation(userId);
    for (const runtime of this.runtimes.values()) {
      if (runtime.thread.resourceId !== `project:${projectId}`) continue;
      for (const [revoke, observerId] of runtime.commandObservers ?? [])
        if (!userId || observerId === userId) revoke();
      for (const subscription of runtime.listeners) {
        if (userId && subscription.userId !== userId) continue;
        subscription.active = false;
        subscription.revoked?.();
        runtime.listeners.delete(subscription);
      }
      if (!userId) {
        clearTimeout(runtime.expiry);
        clearTimeout(runtime.broadcast);
        void runtime.backgroundObserver?.stop();
        void runtime.session?.close();
        this.runtimes.delete(runtime.thread.id);
        void this.recovery?.ownership.release(runtime.thread.id);
        continue;
      }
      this.release(runtime);
    }
  }

  withProjectDeletion<T>(projectId: string, remove: () => Promise<T>) {
    return this.locked(`project:${projectId}`, async () => {
      const activeTasks = await this.backgroundTaskManager?.listTasks({
        resourceId: `project:${projectId}`,
        status: ['pending', 'running', 'suspended'],
        perPage: 1,
      });
      if (activeTasks?.tasks.length) throw new ThreadError('PROJECT_BUSY', 409);
      let page = 0;
      const threadIds: string[] = [];
      while (true) {
        const result = await this.memory.listThreads({
          filter: { resourceId: `project:${projectId}` },
          page,
          perPage: 100,
        });
        threadIds.push(...result.threads.map((thread) => thread.id));
        if (
          result.threads.some(
            (thread) =>
              !!this.runtimes.get(thread.id) &&
              (this.busy(this.runtimes.get(thread.id)!) ||
                this.hasRunningCommands(this.runtimes.get(thread.id)!)),
          )
        )
          throw new ThreadError('PROJECT_BUSY', 409);
        if (!result.hasMore) break;
        page++;
      }
      const result = await remove();
      this.invalidateProject(projectId);
      await Promise.allSettled(
        threadIds.map((id) => this.runner.browsers?.remove(id)),
      );
      return result;
    });
  }

  async shutdown() {
    this.closing = true;
    await this.recoveryWorker?.stop();
    await Promise.allSettled([...this.locks.values()]);
    this.navigation.close();
    if (this.recovery?.manager)
      await drainChatBackgroundTasks(
        this.recovery.manager,
        new Set(this.runtimes.keys()),
      );
    for (const runtime of this.runtimes.values()) {
      clearTimeout(runtime.expiry);
      clearTimeout(runtime.broadcast);
      clearTimeout(runtime.issueRetry);
    }
    await Promise.allSettled(
      [...this.runtimes.values()].flatMap((runtime) => [
        runtime.session?.close(),
        runtime.backgroundObserver?.stop(),
      ]),
    );
    await Promise.allSettled([...this.locks.values()]);
    await this.runner.browsers?.dispose();
    await Promise.all(
      [...this.runtimes.keys()].map((id) =>
        this.recovery?.ownership.release(id),
      ),
    );
    this.runtimes.clear();
  }
}
