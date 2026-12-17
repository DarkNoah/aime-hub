import { isToolUIPart, type UIMessage } from 'ai';
import type {
  ThreadBackgroundTask,
  ThreadCommandSession,
} from '@aime/shared/threads';
import {
  getMessageCompression,
  getMessageCompressions,
} from '../message-compression.js';

export type PreviewPart = UIMessage['parts'][number];
export type PreviewTask = ThreadBackgroundTask | ThreadCommandSession;
type TaskSelection = { kind: 'task'; id: string | number };
export type PreviewTarget = PreviewPart | TaskSelection;
export type MessagePreviewSelection =
  | TaskSelection
  | { kind: 'tool'; toolCallId: string }
  | { kind: 'compression'; cycleId: string }
  | { kind: 'part'; messageId: string; index: number };

export function selectMessagePart(
  messages: UIMessage[],
  part: PreviewTarget,
  tasks?: PreviewTask[],
): MessagePreviewSelection | null {
  if ('kind' in part) return part;
  if (isToolUIPart(part)) {
    const selection = { kind: 'tool', toolCallId: part.toolCallId } as const;
    const active = resolvePreviewTask(tasks, selection);
    return active && 'id' in active
      ? { kind: 'task', id: active.id }
      : selection;
  }
  if (part.type === 'data-background-task-completed') {
    const data = part.data;
    if (
      data &&
      typeof data === 'object' &&
      'taskId' in data &&
      typeof data.taskId === 'string' &&
      tasks?.some((task) => 'id' in task && task.id === data.taskId)
    )
      return { kind: 'task', id: data.taskId };
  }
  const compression = getMessageCompression(part);
  if (compression) return { kind: 'compression', cycleId: compression.cycleId };
  for (const message of messages) {
    const index = message.parts.indexOf(part);
    if (index !== -1) return { kind: 'part', messageId: message.id, index };
  }
  return null;
}

/** A list selection works even when the tool message group was never loaded. */
export function resolvePreviewTask(
  tasks: PreviewTask[] | undefined,
  selection: MessagePreviewSelection | null,
) {
  if (!tasks || !selection) return;
  if (selection.kind === 'task')
    return (
      tasks.find(
        (task) =>
          ('sessionId' in task ? task.sessionId : task.id) === selection.id,
      ) ?? null
    );
  if (selection.kind === 'tool')
    return tasks.find(
      (task) =>
        'toolCallId' in task &&
        task.toolCallId === selection.toolCallId &&
        task.status === 'running',
    );
}

// Resolve against live messages so a selected tool keeps receiving stream updates.
export function resolveMessagePart(
  messages: UIMessage[],
  selection: MessagePreviewSelection | null,
): PreviewPart | null {
  if (!selection || selection.kind === 'task') return null;
  if (selection.kind === 'compression') {
    for (const [part, compression] of getMessageCompressions(messages))
      if (compression.cycleId === selection.cycleId) return part;
    return null;
  }
  if (selection.kind === 'part')
    return (
      messages.find((message) => message.id === selection.messageId)?.parts[
        selection.index
      ] ?? null
    );
  for (const message of messages)
    for (const part of message.parts)
      if (isToolUIPart(part) && part.toolCallId === selection.toolCallId)
        return part;
  return null;
}
