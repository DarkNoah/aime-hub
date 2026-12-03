import type {
  ChatToolGroup,
  ChatToolGroupDetail,
} from '@aime/shared/chat-turns';
import { isToolUIPart, type UIMessage } from 'ai';

/** Detail pages contain disjoint parts, unlike cumulative live message snapshots. */
export function mergeToolGroupPages(
  pages: readonly UIMessage[][],
): UIMessage[] {
  const messages = new Map<string, UIMessage>();
  const toolPositions = new Map<string, Map<string, number>>();
  for (const page of pages) {
    for (const message of page) {
      const previous = messages.get(message.id);
      if (!previous) {
        messages.set(message.id, message);
        continue;
      }
      // Copy on the first overlap. Later pages append to the same owned array.
      let parts = previous.parts;
      let positions = toolPositions.get(message.id);
      if (!positions) {
        parts = [...parts];
        positions = new Map(
          parts.flatMap((part, i) =>
            isToolUIPart(part) ? [[part.toolCallId, i] as const] : [],
          ),
        );
        toolPositions.set(message.id, positions);
      }
      for (const part of message.parts) {
        const index = isToolUIPart(part)
          ? positions.get(part.toolCallId)
          : undefined;
        if (index === undefined) {
          if (isToolUIPart(part)) positions.set(part.toolCallId, parts.length);
          parts.push(part);
        } else parts[index] = part;
      }
      messages.set(message.id, { ...previous, ...message, parts });
    }
  }
  return [...messages.values()];
}

type DetailPage = { revision: string; messages: UIMessage[] };

export type LoadedChatToolGroup = ChatToolGroupDetail & {
  summaryRevision: string;
  pages: DetailPage[];
};

/** Stage updates until every displayed page belongs to the same server snapshot. */
export async function readToolGroupPages(
  group: ChatToolGroup,
  cached: LoadedChatToolGroup | undefined,
  requestedPage: number,
  read: (page: number) => Promise<ChatToolGroupDetail>,
): Promise<LoadedChatToolGroup | undefined> {
  let snapshot: Pick<ChatToolGroup, 'revision' | 'pageRevisions'> =
    cached?.summaryRevision === group.revision ? cached : group;
  const pages = cached?.pages.slice() ?? [];
  let lastPage = Math.max(requestedPage, cached?.page ?? 0);
  let hasMore = cached?.hasMore ?? false;
  const fetched = new Set<number>();
  while (true) {
    const hashes = snapshot.pageRevisions;
    if (hashes) lastPage = Math.min(lastPage, hashes.length - 1);
    let page = 0;
    while (
      page <= lastPage &&
      pages[page]?.revision === (hashes?.[page] ?? snapshot.revision)
    )
      page++;
    if (page > lastPage) break;
    // A page changed again while another page was loading. Keep the visible
    // snapshot intact and let the row coalesce the next refresh.
    if (fetched.has(page)) return undefined;
    fetched.add(page);
    const result = await read(page);
    snapshot = result;
    pages[page] = {
      revision: result.pageRevisions?.[page] ?? result.revision,
      messages: result.messages,
    };
    if (!result.hasMore) lastPage = Math.min(lastPage, page);
    if (page === lastPage) hasMore = result.hasMore;
  }
  pages.length = lastPage + 1;
  const samePages =
    cached?.pages.length === pages.length &&
    pages.every((p, i) => p === cached.pages[i]);
  return {
    id: group.id,
    revision: snapshot.revision,
    summaryRevision: group.revision,
    pageRevisions: snapshot.pageRevisions,
    page: lastPage,
    hasMore: snapshot.pageRevisions
      ? pages.length < snapshot.pageRevisions.length
      : hasMore,
    pages,
    messages: samePages
      ? cached.messages
      : mergeToolGroupPages(pages.map((p) => p.messages)),
  };
}
