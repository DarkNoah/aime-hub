import { threadErrorMessage } from './errors.js';
import { unfinishedTurn, type RecoveryManager } from './restart-recovery.js';
import type { Agent, MastraDBMessage } from '@mastra/core/agent';
import type {
  BackgroundTask,
  TaskContext,
  BackgroundTaskOperation,
} from '@mastra/core/background-tasks';
import type { RequestContext } from '@mastra/core/request-context';
import type { Workspace } from '@mastra/core/workspace';
import type { Memory } from '@mastra/memory';

export function recoveredTaskContext(
  agent: Agent,
  task: BackgroundTask,
  requestContext: RequestContext,
  workspace?: Workspace,
): TaskContext {
  return {
    executor: {
      async execute(args, options) {
        const tools = await agent.getToolsForExecution({
          threadId: task.threadId,
          resourceId: task.resourceId,
          runId: task.runId,
          requestContext,
        });
        const tool =
          Object.hasOwn(tools, task.toolName) && tools[task.toolName];
        if (!tool || !tool.execute) throw new Error('后台任务工具已不可用');
        options?.abortSignal?.throwIfAborted();
        let operation: BackgroundTaskOperation<unknown> | undefined;
        const cancel = () => {
          void Promise.resolve(operation?.cancel?.()).catch(() => {});
        };
        options?.abortSignal?.addEventListener('abort', cancel, { once: true });
        try {
          const result = await tool.execute(args, {
            ...options,
            toolCallId: task.toolCallId,
            messages: [],
            requestContext,
            workspace,
            isBackgroundTask: true,
            background: {
              taskId: task.id,
              disposition: 'deferred',
              adopt(value) {
                if (operation)
                  throw new Error('Background operation already adopted');
                operation = value;
                if (options?.abortSignal?.aborted) cancel();
              },
            },
          });
          const output = operation ? await operation.completion : result;
          options?.abortSignal?.throwIfAborted();
          return output;
        } finally {
          options?.abortSignal?.removeEventListener('abort', cancel);
        }
      },
    },
  };
}

// The old stream's result callback is gone. Replace its exact placeholder before
// resuming the model, including when several tasks occurred in the same message.
export async function saveRecoveredTaskResult(
  memory: Pick<Memory, 'recall' | 'saveMessages'>,
  task: BackgroundTask & { threadId: string; resourceId: string },
) {
  const success = task.status === 'completed';
  const value = success ? task.result : (task.error?.message ?? task.status);
  const outcome = success
    ? { state: 'result' as const, result: value }
    : { state: 'output-error' as const, errorText: String(value) };
  const provider = {
    taskId: task.id,
    status: success ? 'completed' : 'failed',
  };
  const fallbackId = 'recovered-task-' + task.id;
  for (let page = 0; ; page++) {
    const history = await memory.recall({
      threadId: task.threadId,
      resourceId: task.resourceId,
      hideSignals: false,
      perPage: 80,
      page,
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });
    for (const message of history.messages) {
      if (message.id === fallbackId) return;
      if (message.role !== 'assistant') continue;
      for (const part of message.content.parts) {
        if (
          part.type !== 'tool-invocation' ||
          part.toolInvocation.toolCallId !== task.toolCallId
        )
          continue;
        const mastra = part.providerMetadata?.mastra;
        const marker = mastra?.backgroundTask;
        const tasks = message.content.metadata?.backgroundTasks as
          Record<string, { taskId?: string; completedAt?: Date }> | undefined;
        const metadata = tasks?.[task.toolCallId];
        if (
          !(
            marker &&
            typeof marker === 'object' &&
            !Array.isArray(marker) &&
            marker.taskId === task.id
          ) &&
          metadata?.taskId !== task.id
        )
          continue;
        part.toolInvocation = { ...part.toolInvocation, ...outcome };
        part.providerMetadata = {
          ...part.providerMetadata,
          mastra: { ...mastra, modelOutput: null, backgroundTask: provider },
        };
        if (metadata) metadata.completedAt = task.completedAt ?? new Date();
        await memory.saveMessages({ messages: [message] });
        return;
      }
    }
    if (!history.hasMore) break;
  }
  // A crash can happen after dispatch but before the placeholder reaches memory.
  const message: MastraDBMessage = {
    id: fallbackId,
    threadId: task.threadId,
    resourceId: task.resourceId,
    role: 'assistant',
    createdAt: task.completedAt ?? new Date(),
    content: {
      format: 2,
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: {
            toolCallId: task.toolCallId,
            toolName: task.toolName,
            args: task.args,
            ...outcome,
          },
          providerMetadata: { mastra: { backgroundTask: provider } },
        },
      ],
    },
  };
  await memory.saveMessages({ messages: [message] });
}

export async function restartThreadTasks(
  manager: RecoveryManager,
  tasks: BackgroundTask[],
  contextFor: (task: BackgroundTask) => Promise<TaskContext>,
) {
  const active = tasks.filter((task) => unfinishedTurn(task.status));
  for (const task of active) {
    if (manager.taskContexts.has(task.id)) continue;
    if (task.status === 'running' || task.ownerId) {
      if (task.leaseExpiresAt && +task.leaseExpiresAt > Date.now()) continue;
      // Never call restart on a running row: it can forcibly take a live
      // lease. Fence the transition to pending against the exact lease read.
      const store = await manager.getStorage();
      if (
        !(await store.updateTask(
          task.id,
          { status: 'pending', ownerId: undefined, leaseExpiresAt: undefined },
          {
            expectedStatus: task.status,
            expectedOwnerId: task.ownerId ?? null,
            expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
          },
        ))
      )
        continue;
    }
    let context;
    try {
      context = await contextFor(task);
    } catch (error) {
      // Let the manager record the tool's authorization or configuration error
      // on the original task and apply its existing retry budget.
      context = {
        executor: {
          execute: async () => {
            throw error;
          },
        },
      };
    }
    try {
      await manager.restart(task.id, context);
    } catch (error) {
      // restart registers the context before it attempts to reserve a slot.
      manager.taskContexts.delete(task.id);
      if (!threadErrorMessage(error).includes('Concurrency limit reached'))
        throw error;
    }
  }
  return active.length > 0;
}
