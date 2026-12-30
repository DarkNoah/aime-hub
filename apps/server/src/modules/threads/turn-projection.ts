import { isToolUIPart, type UIMessage } from 'ai';
import type { ChatToolSummaryPart } from '@aime/shared/chat-turns';
import type { ToolDisplayConfig } from '@app/plugin-sdk/tools';
import { toolDisplay, toolDisplayConfig } from '../tools/display.js';
import type { ToolResponse } from '@aime/shared/threads';
import { getToolDisplayState } from '@aime/shared/tool-status';
import { getMessageCompression } from '@aime/shared/message-compression';
import { partRevision } from './turn-revision.js';
import { inlineToolMedia } from './overview-media.js';

type Part = UIMessage['parts'][number];
type ToolPart = Extract<Part, { toolCallId: string }>;

export type TurnProjectionOptions = {
  toolDisplay?: (name: string) => ToolDisplayConfig | undefined;
  forceRender?: (toolName: string) => boolean;
  threadId?: string;
  askUserResponses?: ReadonlyMap<string, ToolResponse>;
};

type ProjectionContext = TurnProjectionOptions & {
  turnId: string;
  cursor?: string;
};

// Compatibility for standalone consumers. Runtime callers use the registered
// tool definitions, whose forceRender property is the authoritative policy.
const historicalDisplayTools = new Set([
  'image_gen',
  'video_gen',
  'speech',
  'ask_user',
  'submit_plan',
  'intelligent_ui',
  'request_authorization',
]);

export function toolName(part: ToolPart) {
  return part.type === 'dynamic-tool' ? part.toolName : part.type.slice(5);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pick(value: Record<string, unknown> | undefined, keys: string[]) {
  return Object.fromEntries(
    keys.flatMap((key) =>
      value?.[key] !== undefined ? [[key, value[key]]] : [],
    ),
  );
}

function mediaUrl(
  context: ProjectionContext,
  messageId: string,
  toolCallId: string,
  contentIndex: number,
) {
  if (!context.threadId) return undefined;
  const query = new URLSearchParams({
    messageId,
    toolCallId,
    contentIndex: String(contentIndex),
    ...(context.cursor ? { cursor: context.cursor } : {}),
  });
  return `/api/threads/${encodeURIComponent(context.threadId)}/turns/${encodeURIComponent(context.turnId)}/media?${query}`;
}

function mediaOutput(
  part: ToolPart,
  messageId: string,
  context: ProjectionContext,
) {
  const output = record(part.output);
  if (!output) return undefined;
  const name = toolName(part);
  const path =
    typeof output.file_path === 'string' ? output.file_path : undefined;
  const asset = record(output.asset);
  const threadId =
    context.threadId ??
    (typeof asset?.threadId === 'string' ? asset.threadId : undefined);
  const result = pick(output, [
    'ok',
    'isError',
    'file_path',
    'width',
    'height',
    'duration',
    'sample_rate',
    'sampleRate',
    'status',
    'playback_id',
  ]);
  if (
    name === 'speech' &&
    output.status === 'queued' &&
    typeof output.text === 'string'
  )
    result.text = output.text;
  if (!Array.isArray(output.content)) return result;
  result.content = output.content.flatMap((value, index) => {
    const item = record(value);
    if (!item) return [];
    if (item.type === 'text') {
      // Successful generated-media cards already show the file and metadata.
      return name === 'speech' &&
        (output.ok === false || output.isError === true)
        ? [pick(item, ['type', 'text'])]
        : [];
    }
    const mime = item.mimeType ?? item.mediaType;
    const inline = inlineToolMedia(item);
    const isMedia =
      !!inline ||
      (typeof mime === 'string' && /^(image|audio|video)\//.test(mime)) ||
      /^(image|audio|video|file)(?:-|$)/.test(String(item.type));
    if (!isMedia) return [];
    const remote = [item.url, item.image].find(
      (value): value is string =>
        typeof value === 'string' && /^(https?:\/\/|\/(?!\/))/.test(value),
    );
    const url =
      path && threadId
        ? `/api/threads/${encodeURIComponent(threadId)}/files/raw?${new URLSearchParams({ path })}`
        : (remote ??
          (inline
            ? mediaUrl(context, messageId, part.toolCallId, index)
            : undefined));
    if (!url) return context.threadId ? [] : [item];
    return [
      {
        type: name === 'image_gen' || item.type === 'image' ? 'image' : 'file',
        mimeType:
          mime ??
          (name === 'image_gen' || item.type === 'image'
            ? 'image/*'
            : name === 'video_gen'
              ? 'video/mp4'
              : 'audio/wav'),
        url,
        ...(typeof item.filename === 'string'
          ? { filename: item.filename }
          : {}),
      },
    ];
  });
  return result;
}

const displayParts = new WeakMap<ToolPart, Map<string, ToolPart>>();

/** Construct a display payload without copying provider or reference-media data. */
function displayedTool(
  part: ToolPart,
  messageId: string,
  context: ProjectionContext,
): ToolPart {
  const name = toolName(part);
  const response =
    name === 'ask_user' &&
    part.state !== 'output-error' &&
    part.state !== 'output-denied'
      ? context.askUserResponses?.get(part.toolCallId)
      : undefined;
  const key = JSON.stringify([
    context.threadId,
    context.turnId,
    context.cursor,
    messageId,
    response?.id,
  ]);
  const cached = displayParts.get(part)?.get(key);
  if (cached) return cached;
  let input = part.input;
  let output = part.output;
  let state = part.state;
  let approval = part.approval;
  // Mastra publishes the tool results together after the last question is answered.
  // The overview can already show the user's persisted response to each suspension.
  if (response?.action === 'resume') {
    state = 'output-available';
    output = response.data;
  } else if (response?.action === 'decline') {
    state = 'output-denied';
    output = undefined;
    approval = { id: response.id, approved: false, reason: response.reason };
  }
  const config = context.toolDisplay?.(name) ?? toolDisplayConfig(name);
  // A plugin can also opt into a non-media card that needs its own fields.
  const media =
    name === 'image_gen' ||
    name === 'video_gen' ||
    (name.startsWith('plugin_') && config.category === 'generate');
  if (media) {
    input = undefined;
    output = mediaOutput(part, messageId, context);
  } else if (name === 'speech') {
    input = pick(record(input), [
      'input',
      'text',
      'voice',
      'language',
      'speed',
    ]);
    output = mediaOutput(part, messageId, context);
  } else if (name === 'intelligent_ui') {
    input = Object.fromEntries(
      Object.entries(
        pick(record(input), ['html', 'title', 'tips', 'waitForResponse']),
      ).filter(([key, value]) => key === 'html' || value !== null),
    );
  }
  const displayed = {
    type: part.type,
    ...(part.type === 'dynamic-tool' ? { toolName: part.toolName } : {}),
    toolCallId: part.toolCallId,
    state,
    forceRender: true,
    ...(media
      ? {
          ...toolDisplay(name, part.input, config),
          revision: partRevision(part).slice(0, 16),
        }
      : {}),
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(!media && part.errorText !== undefined
      ? { errorText: part.errorText }
      : {}),
    ...(approval ? { approval } : {}),
  } as ToolPart;
  let contexts = displayParts.get(part);
  if (!contexts) displayParts.set(part, (contexts = new Map()));
  contexts.set(key, displayed);
  return displayed;
}

function toolSummary(
  part: ToolPart,
  options: TurnProjectionOptions,
): ChatToolSummaryPart {
  const name = toolName(part);
  return {
    type: 'data-tool-summary',
    data: {
      name,
      toolCallId: part.toolCallId,
      ...toolDisplay(name, part.input, options.toolDisplay?.(name)),
      state: getToolDisplayState(part.state, part.output, name, part.input),
      revision: partRevision(part).slice(0, 16),
    },
  };
}

function taskCompletion(part: Extract<Part, { type: `data-${string}` }>) {
  const data = record(part.data);
  if (typeof data?.toolName !== 'string') return;
  return {
    type: part.type,
    data: {
      toolName: data.toolName,
      taskId: typeof data.taskId === 'string' ? data.taskId : undefined,
      state: getToolDisplayState(
        'output-available',
        data.result,
        data.toolName,
      ),
    },
  };
}

/** Legacy message views keep their page boundaries but never preload call payloads. */
export function summarizeMessageTools(
  messages: readonly UIMessage[],
  options: TurnProjectionOptions = {},
) {
  return messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      if (isToolUIPart(part)) return toolSummary(part, options);
      if (part.type === 'data-background-task-completed')
        return taskCompletion(part) ?? { type: part.type, data: {} };
      return part;
    }),
  }));
}

export function projectTurn(
  messages: readonly UIMessage[],
  context: ProjectionContext,
) {
  const parts: Part[] = [];
  const positions = new Map<string, number>();
  const forceRender =
    context.forceRender ?? ((name: string) => historicalDisplayTools.has(name));
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const [index, part] of message.parts.entries()) {
      if (isToolUIPart(part)) {
        const visible = forceRender(toolName(part))
          ? displayedTool(part, message.id, context)
          : toolSummary(part, context);
        // Replays can publish several states of one call. Keep its original position.
        const position = positions.get(part.toolCallId);
        if (position !== undefined) parts[position] = visible;
        else positions.set(part.toolCallId, parts.push(visible) - 1);
      } else if (part.type === 'text' && part.text.trim()) {
        parts.push({
          type: 'text',
          text: part.text,
          state: part.state ?? 'done',
        });
      } else if (part.type === 'data-background-task-completed') {
        const completion = taskCompletion(part);
        if (completion) parts.push(completion);
      } else if (part.type === 'file' && part.mediaType.startsWith('image/')) {
        if (context.threadId && part.url.startsWith('data:')) {
          const query = new URLSearchParams({
            messageId: message.id,
            partIndex: String(index),
            ...(context.cursor ? { cursor: context.cursor } : {}),
          });
          parts.push({
            ...part,
            url: `/api/threads/${encodeURIComponent(context.threadId)}/turns/${encodeURIComponent(context.turnId)}/media?${query}`,
          });
        } else parts.push(part);
      } else if (getMessageCompression(part)) parts.push(part);
    }
  }
  return { parts };
}

/** Match the last snapshot selected by projectTurn, scoped to this assistant turn. */
export function findToolCall(
  messages: readonly UIMessage[],
  toolCallId: string,
) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    for (let j = message.parts.length - 1; j >= 0; j--) {
      const part = message.parts[j];
      if (!isToolUIPart(part) || part.toolCallId !== toolCallId) continue;
      if (toolName(part) === 'extract') {
        for (const item of message.parts) {
          if (item.type !== 'data-extract-image') continue;
          const data = record(item.data);
          if (
            data?.toolCallId === toolCallId &&
            typeof data.notice === 'string'
          )
            return {
              ...part,
              toolMetadata: { ...part.toolMetadata, imageNotice: data.notice },
            };
        }
      }
      return part;
    }
  }
}
