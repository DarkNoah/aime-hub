import { isToolUIPart, type UIMessage, type ToolUIPart } from 'ai';
import { getMessageCompression } from './message-compression.js';
import type {
  ThreadSnapshot,
  ThreadBackgroundTask,
  ThreadCommandSession,
} from './threads.js';
import { isIntelligentUiPart } from './intelligent-ui.js';
import { MCP_AUTHORIZATION_TOOL } from './mcp.js';

export function isCompletedAuthorizationPart(part: UIMessage['parts'][number]) {
  return (
    isToolUIPart(part) &&
    (part.type === 'dynamic-tool' ? part.toolName : part.type.slice(5)) ===
      MCP_AUTHORIZATION_TOOL &&
    (part.state === 'output-available' ||
      part.state === 'output-error' ||
      part.state === 'output-denied')
  );
}

export function isSubagentTool(
  name: string | undefined,
): name is `agent-${string}` {
  return !!name?.startsWith('agent-') && name.length > 'agent-'.length;
}

export type ChatSubagentSummary = {
  toolCallId: string;
  toolName: string;
  state: ToolUIPart['state'];
};

export type ToolCategory =
  | 'read'
  | 'write'
  | 'search'
  | 'execute'
  | 'generate'
  | 'interact'
  | 'delegate'
  | 'other';

export type ChatToolSummary = {
  toolCallId: string;
  name: string;
  displayDescription: string;
  category: ToolCategory;
  state: ToolUIPart['state'];
  /** Changes only when this call changes, independently of surrounding text. */
  revision: string;
};

export type ChatToolSummaryPart = {
  type: 'data-tool-summary';
  data: ChatToolSummary;
};

export function isChatToolSummaryPart(
  part: UIMessage['parts'][number],
): part is ChatToolSummaryPart {
  if (part.type !== 'data-tool-summary') return false;
  const data = part.data as Partial<ChatToolSummary> | undefined;
  return (
    !!data &&
    typeof data.toolCallId === 'string' &&
    typeof data.name === 'string' &&
    typeof data.state === 'string' &&
    typeof data.displayDescription === 'string'
  );
}

export type ChatToolDetail = Extract<
  UIMessage['parts'][number],
  { toolCallId: string }
>;

/** Answered questions remain visible when the rest of a turn is collapsed. */
export function isCompletedAskUserPart(part: UIMessage['parts'][number]) {
  return (
    isToolUIPart(part) &&
    (part.type === 'dynamic-tool' ? part.toolName : part.type.slice(5)) ===
      'ask_user' &&
    (part.state === 'output-available' || part.state === 'output-denied')
  );
}

/** Mastra normally starts a new assistant message for each model step.
 * Some adapters keep several steps in a message and mark them with step-start.
 */
export function groupAskUserCalls(messages: readonly UIMessage[]): string[][] {
  const groups: string[][] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const calls = new Set<string>();
    for (const part of message.parts) {
      if (part.type === 'step-start') {
        if (calls.size > 1) groups.push([...calls]);
        calls.clear();
      } else if (
        part.type === 'tool-ask_user' ||
        (part.type === 'dynamic-tool' && part.toolName === 'ask_user')
      ) {
        calls.add(part.toolCallId);
      }
    }
    if (calls.size > 1) groups.push([...calls]);
  }
  return groups;
}

/** Details must add visible content beyond the final text already in the overview. */
export function hasChatTurnDetails(messages: readonly UIMessage[]) {
  let textCount = 0;
  return messages.some(
    (message) =>
      message.role === 'assistant' &&
      message.parts.some((part) => {
        if (part.type === 'text') return !!part.text.trim() && ++textCount > 1;
        if (isChatToolSummaryPart(part)) return true;
        if (isToolUIPart(part))
          return (
            !isIntelligentUiPart(part) &&
            !isCompletedAskUserPart(part) &&
            !isCompletedAuthorizationPart(part)
          );
        if (part.type === 'file') return part.mediaType.startsWith('image/');
        if (part.type === 'data-background-task-completed') {
          const data = part.data;
          return !!(
            data &&
            typeof data === 'object' &&
            'toolName' in data &&
            typeof data.toolName === 'string' &&
            data.toolName.trim()
          );
        }
        return getMessageCompression(part) !== null;
      }),
  );
}

/** Display data only. Complete parts live in the independently loaded detail. */
export type ChatTurnSummary = {
  id: string;
  user: UIMessage | null;
  /** All assistant text, individual tool summaries and forced display parts, in order. */
  assistant: UIMessage | null;
  /** Whether details add visible content beyond the final assistant text. */
  hasDetails?: boolean;
  toolCount: number;
  /** Ordered ask_user call IDs declared together by one model step. */
  askUserGroups?: string[][];
  /** Lightweight badges; full delegation inputs and results stay in turn details. */
  subagents?: ChatSubagentSummary[];
  elapsedMs?: number;
  revision: string;
  assetRevision: string;
  /** Opaque storage boundary, scoped to this thread. Live turns may omit it. */
  cursor?: string;
};

export type ChatTurnPage = {
  turns: ChatTurnSummary[];
  cursor: string | null;
  hasMore: boolean;
};

export type ChatTurnDetail = {
  id: string;
  revision: string;
  messages: UIMessage[];
};

export type ChatBackgroundTask = Pick<
  ThreadBackgroundTask,
  'id' | 'toolCallId' | 'toolName' | 'status' | 'createdAt' | 'progressVersion'
> & { displayDescription: string };
export type ChatCommandSession = Pick<
  ThreadCommandSession,
  'sessionId' | 'status' | 'pid' | 'tty' | 'exitCode' | 'createdAt'
> & { displayDescription: string };

export type ChatTurnSnapshot = Omit<
  ThreadSnapshot<UIMessage>,
  'messages' | 'removedMessageIds' | 'backgroundTasks' | 'commandSessions'
> & {
  backgroundTasks?: ChatBackgroundTask[];
  commandSessions?: ChatCommandSession[];
  turns: ChatTurnSummary[];
  removedTurnIds?: string[];
  activeTurnId: string | null;
  /** True while the active assistant message is streaming a reasoning part. */
  thinking?: boolean;
  canContinue: boolean;
  /** Present on the initial snapshot and on reconnect, never on an update. */
  history?: Pick<ChatTurnPage, 'cursor' | 'hasMore'>;
};
