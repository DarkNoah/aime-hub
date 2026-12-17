import { useCallback, useState } from 'react';
import type { UIMessage } from 'ai';
import {
  resolveMessagePart,
  resolvePreviewTask,
  selectMessagePart,
  type MessagePreviewSelection,
  type PreviewTarget,
  type PreviewTask,
} from './selection';

/** Keep previews attached to live tool call IDs regardless of their presentation. */
export function useMessagePreviewController(
  messages: UIMessage[],
  threadId?: string,
  tasks?: PreviewTask[],
) {
  const [scope, setScope] = useState(threadId);
  const [selection, setSelection] = useState<MessagePreviewSelection | null>(
    null,
  );
  if (scope !== threadId) {
    setScope(threadId);
    setSelection(null);
  }
  const open = useCallback(
    (part: PreviewTarget) => {
      const selection = selectMessagePart(messages, part, tasks);
      if (!selection) return false;
      setSelection(selection);
      return true;
    },
    [messages, tasks],
  );
  const close = useCallback(() => setSelection(null), []);
  return {
    selection,
    task: resolvePreviewTask(tasks, selection),
    part: resolveMessagePart(messages, selection),
    open,
    close,
  };
}
