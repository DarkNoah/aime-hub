import { useEffect, useState } from 'react';
import { isToolUIPart } from 'ai';
import {
  isChatToolSummaryPart,
  type ChatToolDetail,
} from '@aime/shared/chat-turns';
import type {
  ThreadBackgroundTask,
  ThreadCommandSession,
} from '@aime/shared/threads';
import { chatApi } from '../api';
import type {
  MessagePreviewSelection,
  PreviewPart,
  PreviewTask,
} from './selection';

type Detail = ChatToolDetail | ThreadBackgroundTask | ThreadCommandSession;

/** Mounted only for the selected item. Text deltas and other calls never reload it. */
export function usePreviewDetail(
  threadId: string | undefined,
  selection: MessagePreviewSelection | null | undefined,
  part: PreviewPart | null,
  task: PreviewTask | null | undefined,
) {
  const call = selection?.kind === 'detail' && part ? selection : undefined;
  const turnId = call?.turnId;
  const cursor = call?.cursor;
  const toolCallId = call?.toolCallId;
  const taskId =
    task && 'displayDescription' in task
      ? 'sessionId' in task
        ? task.sessionId
        : task.id
      : !task && selection?.kind === 'task' && typeof selection.id === 'string'
        ? selection.id
        : undefined;
  const summary =
    part && isChatToolSummaryPart(part)
      ? part.data
      : part && isToolUIPart(part)
        ? part
        : undefined;
  // Avoid one request per token while the model is constructing arguments.
  const version =
    task?.status ??
    (summary?.state === 'input-streaming'
      ? summary.state
      : summary && 'revision' in summary
        ? summary.revision
        : summary?.state);
  const [attempt, setAttempt] = useState(0);
  // Only a different target needs a blank loading state. Keep the current
  // preview mounted (including scroll and expanded sections) until refresh ends.
  const target =
    threadId && (taskId !== undefined || toolCallId)
      ? JSON.stringify([threadId, taskId, turnId, toolCallId])
      : undefined;
  const requestVersion = JSON.stringify([
    version,
    task && 'progressVersion' in task ? task.progressVersion : undefined,
    attempt,
  ]);
  const [result, setResult] = useState<{
    target: string;
    requestVersion: string;
    value?: Detail;
  }>();
  useEffect(() => {
    if (!threadId || !target) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const value =
          taskId !== undefined
            ? await chatApi.taskDetail(threadId, taskId, controller.signal)
            : await chatApi.toolDetail(
                threadId,
                turnId!,
                toolCallId!,
                cursor,
                controller.signal,
              );
        if (!controller.signal.aborted)
          setResult({ target, requestVersion, value });
      } catch {
        if (!controller.signal.aborted) setResult({ target, requestVersion });
      }
    };
    void load();
    return () => controller.abort();
  }, [target, requestVersion, threadId, taskId, turnId, toolCallId, cursor]);
  const current = result?.target === target ? result : undefined;
  const value = current?.value;
  const error = current?.requestVersion === requestVersion && !value;
  return {
    part: value && 'type' in value ? value : call ? null : part,
    task:
      value && !('type' in value)
        ? value
        : task && 'displayDescription' in task
          ? undefined
          : task,
    loading: !!target && !value && !error,
    error,
    retry: () => setAttempt((n) => n + 1),
  };
}
