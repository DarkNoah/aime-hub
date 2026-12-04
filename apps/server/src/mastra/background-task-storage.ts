import { AsyncLocalStorage } from 'node:async_hooks';
import type { BackgroundTaskManager } from '@mastra/core/background-tasks';
import { BackgroundTasksPG } from '@mastra/pg';

const draining = new AsyncLocalStorage<Set<string>>();

export async function drainChatBackgroundTasks(
  manager: Pick<BackgroundTaskManager, 'getStorage' | 'ownerId' | 'shutdown'>,
  threadIds: Set<string>,
) {
  const store = await manager.getStorage();
  if (store instanceof ChatBackgroundTasksPG)
    store.beginDrain(manager.ownerId, threadIds);
  return draining.run(threadIds, () => manager.shutdown());
}

export class ChatBackgroundTasksPG extends BackgroundTasksPG {
  private stopping?: { ownerId: string; threads: Set<string> };

  beginDrain(ownerId: string, threads: Set<string>) {
    this.stopping = { ownerId, threads };
  }

  override async getTask(id: string) {
    const task = await super.getTask(id);
    // Mastra uses maxRetries to decide whether graceful shutdown should cancel
    // or release an active task. Only the drain reads this view. The stored
    // retry budget still applies to ordinary tool failures.
    if (
      task?.status === 'running' &&
      task.threadId &&
      draining.getStore()?.has(task.threadId) &&
      !task.maxRetries
    )
      return { ...task, maxRetries: 1 };
    return task;
  }

  override async updateTask(
    ...[id, update, fence]: Parameters<BackgroundTasksPG['updateTask']>
  ) {
    // Some tools return an interruption message on abort. Keep the running
    // checkpoint for this owner's interrupted attempt instead of committing
    // that message as a successful result. User cancellation has its own fence.
    if (
      this.stopping &&
      fence?.expectedOwnerId === this.stopping.ownerId &&
      update.status &&
      ['completed', 'failed', 'timed_out'].includes(update.status)
    ) {
      const task = await super.getTask(id);
      if (task?.threadId && this.stopping.threads.has(task.threadId))
        return false;
    }
    // The PG adapter sends string results verbatim to a JSONB parameter and
    // parses string rows again after pg decodes JSONB. Preserve plain text,
    // including text which is itself a valid JSON literal, across both layers.
    return super.updateTask(
      id,
      typeof update.result === 'string'
        ? { ...update, result: JSON.stringify(JSON.stringify(update.result)) }
        : update,
      fence,
    );
  }
}
