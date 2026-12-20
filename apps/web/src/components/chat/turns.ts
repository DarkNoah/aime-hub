import {
  isChatToolSummaryPart,
  type ChatBackgroundTask,
  type ChatToolSummary,
  type ChatTurnSummary,
} from '@aime/shared/chat-turns';
import { splitMessageAttachments } from './message-attachments.js';
import { lastTextPart } from './message-time.js';

export function indexTurn(turn: ChatTurnSummary, pendingTurnId?: string) {
  // A completed text step can still be a progress update while the run is active.
  const last =
    turn.assistant && turn.id !== pendingTurnId
      ? lastTextPart(turn.assistant)
      : undefined;
  const reply = last?.state !== 'streaming' ? last?.text.trim() : undefined;
  if (!turn.user && !reply) return;
  return { id: turn.id, user: turn.user, reply };
}

export function userExcerpt(user: NonNullable<ChatTurnSummary['user']>) {
  const { parts, attachments } = splitMessageAttachments(user);
  const text = parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text.trim())
    .join(' ')
    .trim();
  return text.slice(0, 160) || attachments[0]?.filename;
}

/** History is prepended; live revisions always win over an overlapping page. */
export function mergeTurns(
  current: ChatTurnSummary[],
  incoming: ChatTurnSummary[],
  older = false,
  removedIds: string[] = [],
) {
  const removed = new Set(removedIds);
  const result = new Map<string, ChatTurnSummary>();
  const retained = current.filter((turn) => !removed.has(turn.id));
  for (const turn of older
    ? [...incoming, ...retained]
    : [...retained, ...incoming]) {
    const previous = result.get(turn.id);
    result.set(
      turn.id,
      previous?.revision === turn.revision && previous.cursor === turn.cursor
        ? previous
        : previous
          ? { ...turn, cursor: turn.cursor ?? previous.cursor }
          : turn,
    );
  }
  const turns = [...result.values()];
  return turns.length === current.length &&
    turns.every((turn, index) => turn === current[index])
    ? current
    : turns;
}

// Deferred tools can return a receipt before the actual work finishes. Their
// lifecycle comes from the task feed, independently of subsequent text deltas.
const taskStates = {
  pending: 'input-streaming',
  running: 'input-available',
  suspended: 'approval-requested',
  completed: 'output-available',
  failed: 'output-error',
  timed_out: 'output-error',
  cancelled: 'output-denied',
} satisfies Record<ChatBackgroundTask['status'], ChatToolSummary['state']>;

export function withTaskStates(
  turns: ChatTurnSummary[],
  tasks: ChatBackgroundTask[],
) {
  if (!tasks.length) return turns;
  const byCall = new Map(tasks.map((task) => [task.toolCallId, task]));
  return turns.map((turn) => {
    if (!turn.assistant) return turn;
    let changed = false;
    const parts = turn.assistant.parts.map((part) => {
      if (!isChatToolSummaryPart(part)) return part;
      const task = byCall.get(part.data.toolCallId);
      if (!task || task.toolName !== part.data.name) return part;
      const state = taskStates[task.status];
      if (
        part.data.state === state ||
        (task.status === 'completed' && part.data.state === 'output-error')
      )
        return part;
      changed = true;
      return { ...part, data: { ...part.data, state } };
    });
    return changed
      ? { ...turn, assistant: { ...turn.assistant, parts } }
      : turn;
  });
}
