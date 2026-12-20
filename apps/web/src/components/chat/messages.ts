import {
  isToolUIPart,
  type UIMessage,
  type ToolUIPart,
  type DynamicToolUIPart,
} from 'ai';
import {
  getMessageCompressions,
  getMessageCompression,
  type MessageCompression,
} from './message-compression.js';
import { getToolName, isSpecialTool } from './tool-renderers/registry.js';
import {
  isSubagentTool,
  isChatToolSummaryPart,
  type ChatToolSummary,
} from '@aime/shared/chat-turns';
import { getToolDisplayState } from '@aime/shared/tool-status';
import { lastTextDate, messageDate } from './message-time.js';
import {
  mergeThreadMessages,
  threadMessageSourceIds,
} from '@aime/shared/thread-messages';

export type ChatMessagePart =
  | { type: 'part'; part: UIMessage['parts'][number]; index: number }
  | {
      type: 'compression';
      compression: MessageCompression;
      part: UIMessage['parts'][number];
    }
  | {
      type: 'steps';
      steps: ChatToolSummary[];
      media: (ToolUIPart | DynamicToolUIPart)[];
      id: string;
    }
  | { type: 'tools'; tools: (ToolUIPart | DynamicToolUIPart)[]; id: string };

function mediaStep(
  part: UIMessage['parts'][number],
): ChatToolSummary | undefined {
  if (
    !isToolUIPart(part) ||
    !('displayDescription' in part) ||
    typeof part.displayDescription !== 'string' ||
    !('revision' in part) ||
    typeof part.revision !== 'string'
  )
    return;
  return {
    name: getToolName(part)!,
    toolCallId: part.toolCallId,
    state: getToolDisplayState(part.state, part.output),
    category:
      'category' in part
        ? (part.category as ChatToolSummary['category'])
        : 'generate',
    displayDescription: part.displayDescription,
    revision: part.revision,
  };
}

function isGroupingMetadata(part: UIMessage['parts'][number]) {
  return (
    !isChatToolSummaryPart(part) &&
    (part.type.startsWith('data-') ||
      part.type.startsWith('step-') ||
      part.type === 'reasoning')
  );
}

export function groupMessageParts(
  message: UIMessage,
  interactiveToolIds?: Set<string>,
  compressions = getMessageCompressions([message]),
): ChatMessagePart[] {
  const groups: ChatMessagePart[] = [];
  let toolSequence: Extract<ChatMessagePart, { type: 'tools' }> | undefined;
  for (const [index, part] of message.parts.entries()) {
    if (part.type === 'reasoning') continue;
    // Only adjacent summaries share a visual timeline. Opening it never fetches data.
    const step = isChatToolSummaryPart(part) ? part.data : mediaStep(part);
    if (step && !interactiveToolIds?.has(step.toolCallId)) {
      const media = isToolUIPart(part) ? part : undefined;
      const last = groups.at(-1);
      if (last?.type === 'steps') {
        last.steps.push(step);
        if (media) last.media.push(media);
      } else
        groups.push({
          type: 'steps',
          id: step.toolCallId,
          steps: [step],
          media: media ? [media] : [],
        });
      toolSequence = undefined;
      continue;
    }
    if (
      isToolUIPart(part) &&
      getToolName(part) !== 'speech' &&
      !isSpecialTool(getToolName(part)) &&
      !isSubagentTool(getToolName(part)) &&
      !(
        'forceRender' in part &&
        part.forceRender === true &&
        getToolName(part) !== 'image_gen' &&
        getToolName(part) !== 'video_gen'
      ) &&
      !interactiveToolIds?.has(part.toolCallId)
    ) {
      if (toolSequence) toolSequence.tools.push(part);
      else {
        toolSequence = {
          type: 'tools',
          tools: [part],
          id: `${message.id}:${part.toolCallId}`,
        };
        groups.push(toolSequence);
      }
    } else {
      // Preserve event rendering without breaking the surrounding tool group.
      if (!isGroupingMetadata(part)) toolSequence = undefined;
      if (getMessageCompression(part)) {
        const compression = compressions.get(part);
        if (compression)
          groups.push({ type: 'compression', compression, part });
      } else groups.push({ type: 'part', part, index });
    }
  }
  return groups;
}

export function groupChatMessages(
  messages: UIMessage[],
  interactiveToolIds?: Set<string>,
) {
  const compressions = getMessageCompressions(messages);
  const rows: {
    message: UIMessage;
    sourceIds: string[];
    elapsedMs?: number;
  }[] = [];
  let previousUserMessageTime: number | undefined;
  let lastAssistantTextRow: (typeof rows)[number] | undefined;
  for (const message of mergeThreadMessages([], messages)) {
    const hasAssistantText =
      message.role === 'assistant' &&
      message.parts.some((part) => part.type === 'text' && part.text.trim());
    let elapsedMs: number | undefined;
    if (message.role === 'user') {
      // An undated user message must not fall back to an older user turn.
      previousUserMessageTime = messageDate(message.metadata)?.getTime();
      lastAssistantTextRow = undefined;
    } else if (hasAssistantText) {
      // Only the last assistant text in each user turn gets a duration.
      // Tool, reasoning and task events never replace that text endpoint.
      if (lastAssistantTextRow) lastAssistantTextRow.elapsedMs = undefined;
      const time = lastTextDate(message)?.getTime();
      if (
        time !== undefined &&
        previousUserMessageTime !== undefined &&
        time >= previousUserMessageTime
      )
        elapsedMs = time - previousUserMessageTime;
    }
    const previous = rows.at(-1);
    const lastPart = previous?.message.parts.reduce<
      UIMessage['parts'][number] | undefined
    >((last, part) => (isGroupingMetadata(part) ? last : part), undefined);
    const firstPart = message.parts.find((part) => !isGroupingMetadata(part));
    if (
      previous?.message.role === 'assistant' &&
      message.role === 'assistant' &&
      lastPart &&
      isToolUIPart(lastPart) &&
      message.parts.length > 0 &&
      (!firstPart || isToolUIPart(firstPart))
    ) {
      previous.message = {
        ...previous.message,
        parts: [...previous.message.parts, ...message.parts],
      };
      previous.sourceIds.push(...threadMessageSourceIds(message));
      // Tool grouping keeps the first message's metadata; use the last text's
      // own timestamp for its footer instead of the start of the tool group.
      if (hasAssistantText) previous.elapsedMs = elapsedMs;
    } else
      rows.push({
        message,
        sourceIds: threadMessageSourceIds(message),
        elapsedMs,
      });
    if (hasAssistantText) lastAssistantTextRow = rows.at(-1);
  }
  return rows.map((row) => ({
    ...row,
    parts: groupMessageParts(row.message, interactiveToolIds, compressions),
  }));
}

export function mergeMessages(
  current: UIMessage[],
  incoming: UIMessage[],
  older = false,
  removedMessageIds: string[] = [],
) {
  return older
    ? mergeThreadMessages(incoming, current, removedMessageIds)
    : mergeThreadMessages(current, incoming, removedMessageIds);
}
