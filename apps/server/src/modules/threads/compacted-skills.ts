import type { MastraDBMessage } from '@mastra/core/agent';
import type { ProcessLLMRequestArgs } from '@mastra/core/processors';
import type { MemoryStorage, ThreadStateStorage } from '@mastra/core/storage';
import { formatSkillActivation, type Skill } from '@mastra/core/workspace';
import { MessageInjectionProcessor } from '../../mastra/processors/message-injection.js';

const SKILL_LIMIT = 5;
const STATE_TYPE = 'compacted-skills';
type SkillHistory = { through: number; identifiers: string[] };
type ThreadTarget = { threadId: string; resourceId: string };

/** Messages arrive newest first. A single assistant message can span many steps. */
function* activations(messages: MastraDBMessage[]) {
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const { parts } = message.content;
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i];
      if (part.type !== 'tool-invocation' || part.preliminary) continue;
      const call = part.toolInvocation;
      if (call.toolName !== 'skill' || call.state !== 'result' || call.isError)
        continue;
      const name: unknown = call.args?.name;
      // The native tool reports a missing skill as a successful text result.
      if (
        typeof name === 'string' &&
        name &&
        typeof call.result === 'string' &&
        !call.result.startsWith(`Skill "${name}" not found.`)
      )
        yield name;
    }
  }
}

/** Backfill old threads once. Subsequent compactions only scan the delta. */
async function* compactedActivations(
  memory: MemoryStorage,
  target: ThreadTarget,
  end: Date,
  history: SkillHistory | undefined,
  signal?: AbortSignal,
) {
  const previous =
    history && history.through < end.getTime() ? history : undefined;
  const start = previous && new Date(previous.through);
  for (let page = 0; ; page++) {
    signal?.throwIfAborted();
    const { messages, hasMore } = await memory.listMessages({
      ...target,
      orderBy: { field: 'createdAt', direction: 'DESC' },
      filter: { dateRange: { start, startExclusive: true, end } },
      page,
      perPage: 80,
      includeTotal: false,
    });
    yield* activations(messages);
    if (!hasMore) break;
  }
  yield* previous?.identifiers ?? [];
}

/** Cache only identifiers, scoped to the thread and the committed OM cursor. */
export function compactedSkillContext(
  target: ThreadTarget,
  memory: MemoryStorage,
  store: ThreadStateStorage | undefined,
  lastObservedAt: () => Date | undefined,
) {
  const key = { threadId: target.threadId, type: STATE_TYPE };
  let history: SkillHistory | undefined;

  async function restore(args: ProcessLLMRequestArgs) {
    const end = lastObservedAt();
    const { messageList, requestContext, abortSignal, workspace } = args;
    if (!end || !messageList || !workspace?.skills) return;
    const through = end.getTime();
    history ??= await store?.getState<SkillHistory>(key);
    if (history?.through === through && !history.identifiers.length) return;

    const skills =
      (await workspace.skills.getScoped?.({ requestContext })) ??
      workspace.skills;
    await skills.maybeRefresh();
    // Name and path invocations of the same installation share one slot.
    // Recheck access for this author on every request, never replay stored text.
    const resolved = new Map<string, Skill | null>();
    async function identify(name: string) {
      abortSignal?.throwIfAborted();
      if (!resolved.has(name)) {
        const skill = await skills.get(name).catch(() => null);
        resolved.set(name, skill);
        if (skill) resolved.set(skill.path, skill);
      }
      return resolved.get(name)?.path ?? name;
    }

    if (history?.through !== through) {
      const recent = new Set<string>();
      for await (const name of compactedActivations(
        memory,
        target,
        end,
        history,
        abortSignal,
      )) {
        recent.add(await identify(name));
        if (recent.size === SKILL_LIMIT) break;
      }
      history = { through, identifiers: [...recent] };
      await store?.setState({ ...key, value: history });
    }

    // New activations count toward the same limit, but their native tool
    // results stay in the prompt until OM actually removes them.
    const included = new Set<string>();
    for (const name of activations([...messageList.get.all.db()].reverse())) {
      included.add(await identify(name));
      if (included.size === SKILL_LIMIT) return;
    }
    const restored: string[] = [];
    for (const name of history.identifiers) {
      const path = await identify(name);
      if (included.has(path)) continue;
      included.add(path);
      const skill = resolved.get(path);
      if (skill)
        restored.push(`## ${skill.name}\n${formatSkillActivation(skill)}`);
      if (included.size === SKILL_LIMIT) break;
    }
    if (!restored.length) return;
    return [
      'Previously loaded skills in this thread. Use these instructions only when relevant to the current request.',
      ...restored.reverse(),
    ].join('\n\n');
  }

  return new MessageInjectionProcessor(STATE_TYPE, async (args) => {
    try {
      const text = await restore(args);
      return text ? [{ role: 'user', content: [{ type: 'text', text }] }] : [];
    } catch {
      args.abortSignal?.throwIfAborted();
      // A failed lookup must not block a conversation after successful compaction.
      console.warn('Unable to restore compacted skills for this model step');
      return [];
    }
  });
}
