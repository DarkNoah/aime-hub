import type { PoolClient } from 'pg';
import type { BackgroundTaskManager } from '@mastra/core/background-tasks';
import type { Memory } from '@mastra/memory';
import type { StorageThreadType } from '@mastra/core/memory';

export type ThreadOwnership = {
  acquire(id: string): Promise<boolean>;
  release(id: string): Promise<void>;
};

// All locks use one dedicated connection. PostgreSQL releases them on process death.
export function threadOwnership(client: PoolClient): ThreadOwnership {
  const held = new Set<string>();
  return {
    async acquire(id) {
      if (held.has(id)) return true;
      const { rows } = await client.query(
        "SELECT pg_try_advisory_lock(hashtextextended('chat-thread:' || $1, 0)) AS acquired",
        [id],
      );
      if (rows[0].acquired) held.add(id);
      return rows[0].acquired;
    },
    async release(id) {
      if (held.delete(id))
        await client.query(
          "SELECT pg_advisory_unlock(hashtextextended('chat-thread:' || $1, 0))",
          [id],
        );
    },
  };
}

export type RecoveryManager = Pick<
  BackgroundTaskManager,
  | 'getTask'
  | 'getStorage'
  | 'listTasks'
  | 'restart'
  | 'taskContexts'
  | 'ownerId'
  | 'shutdown'
>;

export const unfinishedTurn = (status: unknown) =>
  status === 'pending' || status === 'running';

export const recoverableThread = (thread: StorageThreadType) =>
  !thread.metadata?.archivedAt &&
  !thread.metadata?.goalJudge &&
  !thread.metadata?.automation &&
  thread.resourceId !== 'system:automations';

export async function restartCandidates(
  memory: Pick<Memory, 'listThreads'>,
  manager?: RecoveryManager,
) {
  const candidates = new Map<string, Set<string>>();
  for (const status of ['running', 'pending']) {
    const { threads } = await memory.listThreads({
      filter: { metadata: { status } },
      perPage: false,
    });
    for (const thread of threads)
      if (recoverableThread(thread) && unfinishedTurn(thread.metadata?.status))
        candidates.set(thread.id, new Set());
  }
  const receipts = await memory.listThreads({
    filter: { metadata: { recoveringTasks: true } },
    perPage: false,
  });
  for (const thread of receipts.threads)
    if (recoverableThread(thread) && thread.metadata?.recoveringTasks)
      candidates.set(thread.id, new Set());
  if (manager) {
    for (let page = 0; ; page++) {
      const { tasks, total } = await manager.listTasks({
        status: ['pending', 'running'],
        page,
        perPage: 100,
      });
      for (const task of tasks) {
        if (manager.taskContexts.has(task.id)) continue;
        const id = task.threadId ?? '';
        const ids = candidates.get(id) ?? new Set<string>();
        ids.add(task.id);
        candidates.set(id, ids);
      }
      if (!tasks.length || (page + 1) * 100 >= total) break;
    }
  }
  return candidates;
}

// Only revisit the startup snapshot while a lease is live, a concurrency slot is
// occupied, or a recovered tool is running. Idle servers perform no polling.
export class ThreadRestartRecovery {
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private scanning?: Promise<void>;
  private candidates?: Map<string, Set<string>>;

  constructor(
    private discover: () => Promise<Map<string, Set<string>>>,
    private recover: (id: string, tasks: Set<string>) => Promise<boolean>,
  ) {}

  start() {
    if (!this.scanning && !this.stopped && !this.timer)
      this.scanning = this.scan().finally(() => {
        this.scanning = undefined;
      });
    return this.scanning;
  }

  private async scan() {
    try {
      this.candidates ??= await this.discover();
      for (const [id, tasks] of this.candidates) {
        if (this.stopped) return;
        try {
          if (await this.recover(id, tasks)) this.candidates.delete(id);
        } catch {
          console.warn('Could not recover interrupted thread, retrying', id);
        }
      }
    } catch {
      console.warn('Could not scan interrupted threads, retrying');
    }
    if (!this.stopped && this.candidates?.size !== 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.start();
      }, 2000);
      this.timer.unref();
    }
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.scanning;
  }
}

// Non-chat producers use Mastra's registered executors and native retry policy.
export async function recoverOtherTasks(
  manager: RecoveryManager,
  ids: Set<string>,
) {
  const store = await manager.getStorage();
  for (const id of ids) {
    const task = await manager.getTask(id);
    if (!task || !unfinishedTurn(task.status) || manager.taskContexts.has(id)) {
      ids.delete(id);
      continue;
    }
    if (
      task.ownerId &&
      task.leaseExpiresAt &&
      +task.leaseExpiresAt > Date.now()
    )
      continue;
    if (task.status === 'running' || task.ownerId) {
      const retry =
        task.status === 'running'
          ? task.maxRetries > 0
          : task.retryCount < task.maxRetries;
      const changed = await store.updateTask(
        id,
        retry
          ? {
              status: 'pending',
              ownerId: undefined,
              leaseExpiresAt: undefined,
              retryCount: task.retryCount + (task.status === 'pending' ? 1 : 0),
            }
          : {
              status: 'failed',
              completedAt: new Date(),
              error: {
                message: 'Worker process terminated before task completed',
              },
              ownerId: undefined,
              leaseExpiresAt: undefined,
            },
        {
          expectedStatus: task.status,
          expectedOwnerId: task.ownerId ?? null,
          expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
        },
      );
      if (!changed) continue;
      if (!retry) {
        ids.delete(id);
        continue;
      }
    }
    await manager.restart(id);
    ids.delete(id);
  }
  return !ids.size;
}
