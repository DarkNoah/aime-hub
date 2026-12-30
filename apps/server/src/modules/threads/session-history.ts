import { isDeepStrictEqual } from 'node:util';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { Memory } from '@mastra/memory';
import type { UIMessage } from 'ai';
import {
  reconcileThreadMessages,
  sortThreadMessages,
} from '@aime/shared/thread-messages';
import { ChatPostgresStore } from '../../mastra/storage.js';
import { threadMessages } from './message-conversion.js';
import type { ChatSessionEvent } from './session.js';

export const SESSION_HISTORY_SIZE = 80;
type CachedRow = { version?: string; messages: UIMessage[] };
type Scope = { threadId: string; resourceId: string };

/** Track the persisted page separately from live drafts and their aliases. */
export class SessionHistory {
  readonly messages = new Map<string, UIMessage>();
  private page = new Map<string, CachedRow>();
  private initialVersions = new Map<string, string>();
  private pending = Promise.resolve();

  constructor(
    private storage: MastraCompositeStore,
    private memory: Pick<Memory, 'recall' | 'settled'>,
    private scope: Scope,
    private present: (message: UIMessage) => UIMessage,
    private emit: (event: ChatSessionEvent) => void,
  ) {}

  async prepare() {
    await this.memory.settled();
    // Read versions BEFORE the subscription snapshot. A concurrent write can
    // then cause one extra read, never mark an older payload as up to date.
    if (this.storage instanceof ChatPostgresStore) {
      const rows = await this.storage.messageVersions(
        this.scope,
        SESSION_HISTORY_SIZE,
        [],
      );
      this.initialVersions = new Map(rows.map((row) => [row.id, row.version]));
    }
  }

  initialize(rows: MastraDBMessage[]) {
    this.page = new Map(
      rows.map((row) => [
        row.id,
        {
          version: this.initialVersions.get(row.id),
          messages: threadMessages([row]),
        },
      ]),
    );
    this.initialVersions.clear();
    return this.reconcile([], []);
  }

  refresh(streamedIds: string[] = []) {
    // Stream completion and the subscription can finish the same turn together.
    const work = this.pending.then(async () => {
      await this.memory.settled();
      const removed = await this.readChanges();
      this.reconcile(streamedIds, removed);
    });
    this.pending = work.catch(() => {});
    return work;
  }

  private async readChanges() {
    if (this.storage instanceof ChatPostgresStore) {
      const versions = await this.storage.messageVersions(
        this.scope,
        SESSION_HISTORY_SIZE,
        [...this.page.keys()],
      );
      const existing = new Set(versions.map((row) => row.id));
      const recent = versions.slice(0, SESSION_HISTORY_SIZE).reverse();
      const changed = recent.filter(
        (row) => this.page.get(row.id)?.version !== row.version,
      );
      if (!changed.length && this.page.size === recent.length) return [];
      const fetched = new Map<string, UIMessage[]>();
      if (changed.length) {
        const store = await this.storage.getStore('memory');
        if (!store) throw new Error('Chat memory store unavailable');
        const { messages } = await store.listMessagesById({
          messageIds: changed.map((row) => row.id),
        });
        // Mastra's ID lookup isn't scoped. Recheck both owners after the read.
        for (const row of messages) {
          if (
            row.threadId === this.scope.threadId &&
            row.resourceId === this.scope.resourceId
          )
            fetched.set(row.id, threadMessages([row]));
        }
      }
      const ordered = new Map<string, CachedRow>();
      for (const { id, version } of recent) {
        const cached = this.page.get(id);
        const messages = fetched.get(id);
        if (cached?.version === version) ordered.set(id, cached);
        else if (messages) ordered.set(id, { version, messages });
        else existing.delete(id);
      }
      return this.replacePage(ordered, existing);
    }

    // In-memory and third-party stores may have no row revision API.
    const result = await this.memory.recall({
      ...this.scope,
      perPage: SESSION_HISTORY_SIZE,
      hideSignals: false,
    });
    const next = new Map<string, CachedRow>();
    for (const row of result.messages)
      next.set(row.id, { messages: threadMessages([row]) });
    return this.replacePage(
      next,
      result.hasMore ? undefined : new Set(next.keys()),
    );
  }

  private replacePage(next: Map<string, CachedRow>, existing?: Set<string>) {
    const deleted: string[] = [];
    if (existing) {
      for (const [id, entry] of this.page)
        if (!existing.has(id))
          deleted.push(...entry.messages.map((message) => message.id));
    }
    this.page = next;
    return deleted;
  }

  private reconcile(streamedIds: string[], deleted: string[]) {
    const saved = sortThreadMessages(
      [...this.page.values()].flatMap((row) => row.messages.map(this.present)),
    );
    // A streamed draft can match a different saved ID by its content. Keep
    // the full window for that check, but skip identical snapshots otherwise.
    const incoming = streamedIds.length
      ? saved
      : saved.filter((m) => this.messages.get(m.id) !== m);
    const current = sortThreadMessages(
      [...this.messages.values()].filter((m) => !deleted.includes(m.id)),
    );
    const merged =
      incoming.length || streamedIds.length
        ? reconcileThreadMessages(current, incoming, streamedIds)
        : current;
    const retained = new Set(merged.map((m) => m.id));
    const removedMessageIds = [
      ...new Set([...this.messages.keys(), ...streamedIds]),
    ].filter((id) => !retained.has(id));
    const changed: UIMessage[] = [];
    for (const id of removedMessageIds) this.messages.delete(id);
    for (const message of merged) {
      const old = this.messages.get(message.id);
      if (old === message || isDeepStrictEqual(old, message)) continue;
      this.messages.set(message.id, message);
      changed.push(message);
    }
    this.emit({
      type: 'reconcile',
      persistedInputIds: saved
        .filter((m) => m.role === 'user')
        .map((m) => m.id),
      messages: changed,
      removedMessageIds,
    });
    this.emit({ type: 'goal' });
    return saved;
  }
}
