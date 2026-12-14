import type { ChatTurnSummary } from '@aime/shared/chat-turns';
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
