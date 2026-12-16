import { createHash } from 'node:crypto';
import { isToolUIPart, type UIMessage } from 'ai';
import {
  TOOL_GROUP_PAGE_SIZE,
  type ChatToolGroup,
} from '@aime/shared/chat-turns';
import type { ToolResponse } from '@aime/shared/threads';
import { getToolDisplayState } from '@aime/shared/tool-status';
import { getMessageCompression } from '@aime/shared/message-compression';
import { partRevision } from './turn-revision.js';
import { inlineToolMedia } from './overview-media.js';

type Part = UIMessage['parts'][number];
type ToolPart = Extract<Part, { toolCallId: string }>;

export type TurnProjectionOptions = {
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
  if (!output)
    return typeof part.output === 'string' && part.output.startsWith('data:')
      ? undefined
      : part.output;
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
  if (!Array.isArray(output.content)) return result;
  result.content = output.content.flatMap((value, index) => {
    const item = record(value);
    if (!item) return [];
    if (item.type === 'text') {
      // Successful generated-media cards already show the file and metadata.
      return output.ok === false || output.isError === true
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
        type: name === 'image_gen' ? 'image' : 'file',
        mimeType:
          mime ??
          (name === 'image_gen'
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
  if (name === 'image_gen' || name === 'video_gen') {
    input = {};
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
  } else if (name.startsWith('plugin_') && context.threadId) {
    const result = record(output);
    if (Array.isArray(result?.content)) {
      output = {
        ...result,
        content: result.content.map((value, index) => {
          const item = record(value);
          if (!item || !inlineToolMedia(item)) return value;
          return {
            ...pick(item, [
              'type',
              'mimeType',
              'mediaType',
              'filename',
              'text',
            ]),
            url: mediaUrl(context, messageId, part.toolCallId, index),
          };
        }),
      };
    }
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
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(part.errorText !== undefined ? { errorText: part.errorText } : {}),
    ...(approval ? { approval } : {}),
  } as ToolPart;
  let contexts = displayParts.get(part);
  if (!contexts) displayParts.set(part, (contexts = new Map()));
  contexts.set(key, displayed);
  return displayed;
}

type HiddenPart = { message: UIMessage; part: Part; index: number };
export type ProjectedToolGroup = {
  summary: ChatToolGroup & { pageRevisions: string[] };
  messages: UIMessage[];
};

function groupId(first: HiddenPart) {
  return isToolUIPart(first.part)
    ? first.part.toolCallId
    : `${first.message.id}:${first.index}`;
}

function toolGroup(parts: HiddenPart[], page?: number): ProjectedToolGroup {
  const start = page === undefined ? 0 : page * TOOL_GROUP_PAGE_SIZE;
  const end = page === undefined ? parts.length : start + TOOL_GROUP_PAGE_SIZE;
  const calls = new Map<string, keyof ChatToolGroup['statusCounts']>();
  const messages: UIMessage[] = [];
  const pageRevisions: string[] = [];
  let hash = createHash('sha256');
  for (const [index, { message, part }] of parts.entries()) {
    hash.update(JSON.stringify([message.id, partRevision(part)]));
    if (
      (index + 1) % TOOL_GROUP_PAGE_SIZE === 0 ||
      index === parts.length - 1
    ) {
      pageRevisions.push(hash.digest('hex'));
      if (index < parts.length - 1) hash = createHash('sha256');
    }
    if (isToolUIPart(part)) {
      const state = getToolDisplayState(part.state, part.output);
      const failed = state === 'output-error' || state === 'output-denied';
      // Repeated snapshots of a call contribute only its latest state.
      calls.set(
        part.toolCallId,
        failed
          ? 'failed'
          : part.state === 'output-available'
            ? 'success'
            : 'running',
      );
    }
    if (index < start || index >= end) continue;
    if (messages.at(-1)?.id === message.id) messages.at(-1)!.parts.push(part);
    else messages.push({ ...message, parts: [part] });
  }
  const statusCounts = { success: 0, failed: 0, running: 0 };
  for (const state of calls.values()) statusCounts[state]++;
  return {
    summary: {
      id: groupId(parts[0]),
      count: calls.size,
      statusCounts,
      revision:
        pageRevisions.length === 1
          ? pageRevisions[0]
          : createHash('sha256').update(pageRevisions.join('')).digest('hex'),
      pageRevisions,
      state:
        statusCounts.running > 0
          ? 'running'
          : statusCounts.failed > 0
            ? 'failed'
            : 'completed',
    },
    messages,
  };
}

type VisiblePart = {
  messageId: string;
  part: Extract<Part, { type: 'text' }> | ToolPart;
};

/** The overview and detail locators must split groups at exactly the same boundaries. */
function* turnSegments(
  messages: readonly UIMessage[],
  forceRender = (name: string) => historicalDisplayTools.has(name),
): Generator<HiddenPart[] | VisiblePart> {
  let hidden: HiddenPart[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') {
      if (hidden.length) yield hidden;
      hidden = [];
      continue;
    }
    for (const [index, part] of message.parts.entries()) {
      if (part.type === 'text' && !part.text.trim()) continue;
      if (
        part.type === 'text' ||
        (isToolUIPart(part) && forceRender(toolName(part)))
      ) {
        if (hidden.length) yield hidden;
        hidden = [];
        yield { messageId: message.id, part };
      } else if (
        isToolUIPart(part) ||
        (part.type === 'file' && part.mediaType.startsWith('image/')) ||
        getMessageCompression(part) !== null ||
        (part.type === 'data-background-task-completed' &&
          typeof record(part.data)?.toolName === 'string')
      )
        hidden.push({ message, part, index });
    }
  }
  if (hidden.length) yield hidden;
}

export function projectTurn(
  messages: readonly UIMessage[],
  context: ProjectionContext,
) {
  const parts: Part[] = [];
  const groups: ProjectedToolGroup[] = [];
  for (const segment of turnSegments(messages, context.forceRender)) {
    if (Array.isArray(segment)) {
      const group = toolGroup(segment);
      groups.push(group);
      parts.push({ type: 'data-tool-group', data: group.summary });
    } else {
      const { part, messageId } = segment;
      parts.push(
        part.type === 'text'
          ? { type: 'text', text: part.text, state: part.state ?? 'done' }
          : displayedTool(part, messageId, context),
      );
    }
  }
  return { parts, groups };
}

export function findToolGroup(
  messages: readonly UIMessage[],
  id: string,
  forceRender?: TurnProjectionOptions['forceRender'],
  page?: number,
) {
  for (const segment of turnSegments(messages, forceRender)) {
    if (Array.isArray(segment) && groupId(segment[0]) === id)
      return toolGroup(segment, page);
  }
}
