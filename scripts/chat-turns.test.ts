import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatTurnSummary } from '@aime/shared/chat-turns';
import { hasChatTurnDetails } from '@aime/shared/chat-turns';
import { INTELLIGENT_UI_TOOL } from '@aime/shared/intelligent-ui';
import { isToolUIPart, type UIMessage } from 'ai';
import { summarizeTurn } from '../apps/server/src/modules/threads/turns.js';
import { mergeTurns } from '../apps/web/src/components/chat/turns.js';
import { getToolAttachments } from '../apps/web/src/components/chat/tool-attachments.js';

const turn = (id: string, revision = 'initial'): ChatTurnSummary => ({
  id,
  revision,
  toolCount: 0,
  assetRevision: '',
  user: { id, role: 'user', parts: [{ type: 'text', text: id }] },
  assistant: null,
});

test('generated images stay in overview order with lightweight, downloadable attachments', () => {
  const output = {
    ok: true,
    file_path: 'outputs/images/generated & edited.png',
    asset: { threadId: 'thread/id' },
    content: [
      { type: 'text', text: 'Image saved successfully' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ],
  };
  const staticImage = {
    type: 'tool-image_gen',
    toolCallId: 'first-image',
    state: 'output-available',
    input: { prompt: 'private prompt', ref_images: ['large reference data'] },
    output,
  } as const;
  const dynamicImage = {
    ...staticImage,
    type: 'dynamic-tool',
    toolName: 'image_gen',
    toolCallId: 'second-image',
    output: JSON.stringify(output),
  } as const;
  const final = { type: 'text', text: 'Generated images', state: 'done' } as const;
  const messages: UIMessage[] = [
    { id: 'first', role: 'assistant', parts: [staticImage] },
    { id: 'second', role: 'assistant', parts: [final, dynamicImage] },
  ];
  const original = structuredClone(messages);
  const summary = summarizeTurn({ id: 'turn', messages });
  assert.deepEqual(
    summary.assistant?.parts.map((part) =>
      isToolUIPart(part) ? part.toolCallId : part.type,
    ),
    ['first-image', 'text', 'second-image'],
  );
  assert.equal(summary.hasDetails, false);
  assert.equal(summary.toolCount, 2);
  const attachments = getToolAttachments(
    summary.assistant!.parts.filter(isToolUIPart),
  );
  assert.equal(attachments.length, 2);
  for (const attachment of attachments) {
    assert.equal(attachment.filename, 'generated & edited.png');
    assert.equal(attachment.workspacePath, output.file_path);
    assert.equal(attachment.mediaType, 'image/png');
    assert.equal(
      attachment.url,
      '/api/threads/thread%2Fid/files/raw?path=outputs%2Fimages%2Fgenerated+%26+edited.png',
    );
  }
  assert.doesNotMatch(
    JSON.stringify(summary),
    /large reference data|iVBORw0KGgo=|Image saved successfully/,
  );
  assert.deepEqual(messages, original);

  const imageOnly = summarizeTurn({ id: 'turn', messages: [messages[0]] });
  assert.equal(imageOnly.assistant?.parts.length, 1);
  assert.equal(imageOnly.assistant?.id, 'first');
});

test('generated image status remains visible and ordinary tools become summaries', () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
  const part = {
    type: 'tool-image_gen',
    toolCallId: 'image',
    state: 'output-available',
    input: { prompt: 'Draw an image' },
    output: { ok: true, content: [image] },
  } as const;
  const summarize = (part: UIMessage['parts'][number]) =>
    summarizeTurn({
      id: 'turn',
      messages: [{ id: 'assistant', role: 'assistant', parts: [part] }],
    });
  const summary = summarize(part);
  assert.equal(
    getToolAttachments(summary.assistant!.parts.filter(isToolUIPart))[0].url,
    'data:image/png;base64,iVBORw0KGgo=',
  );
  for (const output of [
    { ok: false, content: [image] },
    { isError: true, content: [image] },
    { ok: true, content: [{ type: 'text', text: 'No image' }] },
    'invalid JSON',
    null,
  ])
    assert.equal(summarize({ ...part, output }).assistant?.parts[0]?.type, 'tool-image_gen');
  assert.equal(
    summarize({
      type: 'tool-image_gen',
      toolCallId: 'pending',
      state: 'input-available',
      input: {},
    }).assistant?.parts[0]?.type,
    'tool-image_gen',
  );
  assert.equal(summarize({ ...part, type: 'tool-read_file' }).assistant?.parts[0]?.type, 'data-tool-summary');
});

test('a final reply with empty reasoning has no additional details to expand', () => {
  const messages: UIMessage[] = [
    { id: 'user', role: 'user', parts: [{ type: 'text', text: 'Question' }] },
    {
      id: 'assistant',
      role: 'assistant',
      parts: [
        { type: 'reasoning', text: '', state: 'done' },
        {
          type: 'text',
          text: 'The final reply already shown in the overview.',
        },
        { type: 'step-start' },
        { type: 'text', text: '  ' },
        { type: 'source-url', sourceId: 'source', url: 'https://example.com' },
      ],
    },
  ];
  const summary = summarizeTurn({ id: 'user', messages });
  assert.equal(summary.hasDetails, false);
  assert.equal(hasChatTurnDetails(messages), false);
  assert.deepEqual(summary.assistant?.parts, [
    {
      type: 'text',
      text: 'The final reply already shown in the overview.',
      state: 'done',
    },
  ]);
});

test('tool calls and intermediate text contribute visible details while reasoning stays hidden', () => {
  const final: UIMessage = {
    id: 'final',
    role: 'assistant',
    parts: [{ type: 'text', text: 'Final reply' }],
  };
  const additions: UIMessage['parts'][number][] = [
    { type: 'text', text: 'An intermediate update' },
    { type: 'reasoning', text: 'Actual reasoning' },
    {
      type: 'tool-read_file',
      toolCallId: 'read',
      state: 'output-available',
      input: {},
      output: 'Read result',
    },
  ];
  for (const part of additions) {
    const messages: UIMessage[] = [
      { id: 'progress', role: 'assistant', parts: [part] },
      final,
    ];
    assert.equal(summarizeTurn({ id: 'turn', messages }).hasDetails, isToolUIPart(part));
    assert.equal(hasChatTurnDetails(messages), part.type !== 'reasoning');
    assert.equal(
      hasChatTurnDetails([{ ...final, parts: [part, ...final.parts] }]),
      part.type !== 'reasoning',
    );
  }
});

test('older pages prepend without overriding live updates or duplicating their boundary', () => {
  const live = { ...turn('b', 'live'), cursor: undefined };
  const merged = mergeTurns(
    [live, turn('c')],
    [turn('a'), { ...turn('b'), cursor: 'stored-boundary' }],
    true,
  );
  assert.deepEqual(
    merged.map((item) => item.id),
    ['a', 'b', 'c'],
  );
  assert.equal(merged[1].revision, 'live');
  assert.equal(merged[1].cursor, 'stored-boundary');
});

test('live snapshots replace summaries in place and remove reconciled turns', () => {
  const a = turn('a');
  const result = mergeTurns([a, turn('b')], [turn('b', 'new'), turn('c')]);
  assert.equal(result[0], a);
  assert.deepEqual(
    result.map((item) => item.id),
    ['a', 'b', 'c'],
  );
  assert.equal(result[1].revision, 'new');
  assert.deepEqual(
    mergeTurns(result, [turn('replacement')], false, ['b']).map(
      (item) => item.id,
    ),
    ['a', 'c', 'replacement'],
  );
});

test('IntelligentUI remains in the overview without adding an empty details section', () => {
  const panel = {
    type: `tool-${INTELLIGENT_UI_TOOL}`,
    toolCallId: 'panel',
    state: 'output-available',
    input: { html: '<p>Weather</p>' },
    output: { rendered: true },
  } as const;
  const messages = [
    {
      id: 'assistant',
      role: 'assistant',
      parts: [panel, { type: 'text', text: 'Forecast ready.' }],
    },
  ] as UIMessage[];
  const summary = summarizeTurn({ id: 'turn', messages });
  assert.equal(summary.hasDetails, false);
  assert.equal(summary.toolCount, 1);
  assert.deepEqual(summary.assistant?.parts, [
    { ...panel, forceRender: true },
    { type: 'text', text: 'Forecast ready.', state: 'done' },
  ]);
  const pending = summarizeTurn({
    id: 'pending',
    messages: [
      {
        id: 'assistant',
        role: 'assistant',
        parts: [
          {
            type: panel.type,
            toolCallId: panel.toolCallId,
            input: panel.input,
            state: 'input-available',
          },
        ],
      },
    ],
  });
  assert.equal(
    pending.assistant?.parts[0]?.type,
    panel.type,
    'pending panels retain their display part and are paired with the interaction by the renderer',
  );
});

test('overview preserves panel order around final text across parts and messages', () => {
  const before = {
    type: `tool-${INTELLIGENT_UI_TOOL}`,
    toolCallId: 'before',
    state: 'output-available',
    input: { html: '<p>Before</p>' },
    output: { rendered: true },
  } as const;
  const after = { ...before, toolCallId: 'after' };
  const final = { type: 'text', text: 'Final reply', state: 'done' } as const;
  const intermediate = { type: 'text', text: 'Preparing report' } as const;
  const parts = [intermediate, before, final, after];
  for (const messages of [
    [{ id: 'assistant', role: 'assistant' as const, parts }],
    parts.map((part, index) => ({
      id: 'assistant-' + index,
      role: 'assistant' as const,
      parts: [part],
    })),
  ]) {
    const summary = summarizeTurn({ id: 'turn', messages });
    assert.deepEqual(summary.assistant?.parts, [
      { ...intermediate, state: 'done' },
      { ...before, forceRender: true },
      final,
      { ...after, forceRender: true },
    ]);
    assert.equal(
      summary.hasDetails,
      false,
      'all text is already displayed outside details',
    );
    assert.equal(summary.toolCount, 2);
  }
  const panelOnly = summarizeTurn({
    id: 'panel-only',
    messages: [{ id: 'assistant', role: 'assistant', parts: [before, after] }],
  });
  assert.deepEqual(panelOnly.assistant?.parts, [
    { ...before, forceRender: true },
    { ...after, forceRender: true },
  ]);
  assert.equal(panelOnly.hasDetails, false);
});
