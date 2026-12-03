import assert from 'node:assert/strict';
import test from 'node:test';
import { isToolUIPart, type UIMessage } from 'ai';
import type {
  ChatToolGroup,
  ChatToolGroupDetail,
} from '@aime/shared/chat-turns';
import {
  mergeToolGroupPages,
  readToolGroupPages,
} from '../apps/web/src/components/chat/tool-group-pages.js';

const tool = (index: number): UIMessage['parts'][number] => ({
  type: 'tool-read_file',
  toolCallId: `call-${index}`,
  state: 'output-available',
  input: { path: `${index}.txt` },
  output: `result-${index}`,
});
const message = (parts: UIMessage['parts']): UIMessage => ({
  id: 'assistant',
  role: 'assistant',
  parts,
});

test('tool group pages append disjoint parts of the same message in execution order', () => {
  const first = [message(Array.from({ length: 20 }, (_, i) => tool(i)))];
  const second = [message(Array.from({ length: 20 }, (_, i) => tool(i + 20)))];
  const merged = mergeToolGroupPages([first, second]);
  assert.deepEqual(
    merged[0].parts.filter(isToolUIPart).map((part) => part.toolCallId),
    Array.from({ length: 40 }, (_, i) => `call-${i}`),
  );
  assert.equal(first[0].parts.length, 20);
  assert.equal(second[0].parts.length, 20);
});

test('tool group paging preserves reasoning pages and replaces overlapping tools in place', () => {
  const reasoning = { type: 'reasoning', text: 'First reasoning' } as const;
  const merged = mergeToolGroupPages([
    [message([reasoning, tool(0)])],
    [
      message([
        { ...tool(0), output: 'updated' } as UIMessage['parts'][number],
        tool(1),
      ]),
    ],
  ]);
  assert.equal(merged[0].parts.length, 3);
  assert.deepEqual(merged[0].parts[0], reasoning);
  assert.equal(merged[0].parts.filter(isToolUIPart)[0].output, 'updated');
  const fromReasoning = mergeToolGroupPages([
    [message([reasoning])],
    [message([tool(1)])],
  ]);
  assert.deepEqual(fromReasoning[0].parts, [reasoning, tool(1)]);
});

function summary(revision: string, pageRevisions?: string[]): ChatToolGroup {
  return {
    id: 'group',
    revision,
    pageRevisions,
    count: 25,
    state: 'completed',
    statusCounts: { success: 25, running: 0, failed: 0 },
  };
}

function page(
  group: ChatToolGroup,
  index: number,
  hasMore: boolean,
): ChatToolGroupDetail {
  return { ...group, page: index, hasMore, messages: [message([tool(index)])] };
}

test('paging reconciles an update racing the second page without dropping it', async () => {
  const before = summary('old', ['a', 'b']);
  const after = summary('new', ['changed', 'b']);
  const cached = await readToolGroupPages(before, undefined, 0, async () =>
    page(before, 0, true),
  );
  const reads: number[] = [];
  const result = await readToolGroupPages(before, cached, 1, async (index) => {
    reads.push(index);
    return page(after, index, index === 0);
  });
  assert.deepEqual(reads, [1, 0]);
  assert.equal(result?.page, 1);
  assert.equal(result.revision, 'new');
  assert.deepEqual(
    result.pages.map((p) => p.revision),
    after.pageRevisions,
  );
  assert.deepEqual(result.messages[0].parts, [tool(0), tool(1)]);
  const shrunk = await readToolGroupPages(
    summary('shrunk', ['changed']),
    result,
    1,
    async () => assert.fail('matching first page should survive shrink'),
  );
  assert.equal(shrunk?.page, 0);
  assert.deepEqual(shrunk.messages[0].parts, [tool(0)]);
  assert.equal(shrunk.hasMore, false);
});

test('legacy summaries and responses can append, refresh and shrink without page hashes', async () => {
  const before = summary('legacy');
  const cached = await readToolGroupPages(before, undefined, 1, async (i) =>
    page(before, i, i === 0),
  );
  assert.equal(cached?.page, 1);
  const after = summary('updated');
  const result = await readToolGroupPages(after, cached, 1, async (i) => {
    assert.equal(i, 0);
    return page(after, i, false);
  });
  assert.equal(result?.page, 0);
  assert.equal(result.hasMore, false);
});
