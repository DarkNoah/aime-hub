import assert from 'node:assert/strict';
import test from 'node:test';
import { isToolUIPart, type ToolUIPart, type UIMessage } from 'ai';
import { isChatToolSummaryPart } from '@aime/shared/chat-turns';
import { getToolDisplayState } from '@aime/shared/tool-status';
import { activeTurnState, groupTurns, summarizeTurn } from './turns.js';
import { findToolCall } from './turn-projection.js';
import {
  isToolForceRendered,
  registeredToolDisplay,
  registeredToolIds,
} from '../tools/registry.js';

type Part = UIMessage['parts'][number];
const assistant = (id: string, parts: Part[]): UIMessage => ({
  id,
  role: 'assistant',
  parts,
});
const text = (value: string): Part => ({ type: 'text', text: value });
const tool = (id: string, output: unknown = 'large result'): Part => ({
  type: 'tool-read_file',
  toolCallId: id,
  state: 'output-available',
  input: { path: 'example.txt' },
  output,
});
const summaries = (parts: Part[]) =>
  parts.filter(isChatToolSummaryPart).map((part) => part.data);

test('each registered definition provides a display selector and a category', () => {
  for (const id of registeredToolIds) {
    const config = registeredToolDisplay(id)!;
    assert.equal(typeof config.displayDescription, 'function', id);
    assert.notEqual(config.category, 'other', id);
  }
  assert.equal(
    registeredToolDisplay('read_file')?.displayDescription({
      path: 'file.txt',
    }),
    'file.txt',
  );
  assert.equal(
    registeredToolDisplay('video_gen')?.displayDescription({ prompt: 'demo' }),
    'demo',
  );
});

test('display status recognizes explicit result errors and preserves raw tools and other states', () => {
  for (const output of [
    { isError: true },
    { ok: false },
    '{"isError":true}',
    '{"ok":false}',
  ]) {
    const part = tool('failed', output);
    assert.ok(isToolUIPart(part));
    const original = structuredClone(part);
    assert.equal(getToolDisplayState(part.state, part.output), 'output-error');
    assert.deepEqual(part, original);
  }
  for (const output of [
    undefined,
    null,
    'Error: plain text is not a structured failure flag',
    '{invalid json',
    'null',
    '{"isError":"true","ok":"false"}',
    { content: { isError: true } },
    [{ isError: true }],
    { isError: false, ok: true },
  ])
    assert.equal(
      getToolDisplayState('output-available', output),
      'output-available',
    );
  const otherStates: ToolUIPart['state'][] = [
    'input-streaming',
    'input-available',
    'approval-requested',
    'approval-responded',
    'output-denied',
    'output-error',
  ];
  for (const state of otherStates)
    assert.equal(getToolDisplayState(state, { isError: true }), state);
});

test('display status keeps the legacy JSON parsing limit for large results', () => {
  const errorJson = '{"isError":true}';
  assert.equal(
    getToolDisplayState('output-available', errorJson.padEnd(16_384)),
    'output-error',
  );
  assert.equal(
    getToolDisplayState('output-available', errorJson.padEnd(16_385)),
    'output-available',
  );
  assert.equal(
    getToolDisplayState('output-available', {
      isError: true,
      content: 'x'.repeat(16_385),
    }),
    'output-error',
  );
});

test('registered display tools expose their definition flag without creating execution tools', () => {
  for (const name of [
    'image_gen',
    'speech',
    'ask_user',
    'intelligent_ui',
    'request_authorization',
  ])
    assert.equal(isToolForceRendered(name), true, name);
  for (const name of ['read_file', 'view_file', 'exec', 'unknown'])
    assert.equal(isToolForceRendered(name), false, name);
});

test('consecutive tools stay in order across messages while reasoning stays out of the overview and details', () => {
  const reasoning: Part = { type: 'reasoning', text: 'hidden reasoning' };
  const turn = {
    id: 'turn',
    messages: [
      assistant('a', [text('First update'), reasoning, tool('one')]),
      assistant('b', [
        tool('two'),
        { type: 'step-start' },
        text('Second update'),
      ]),
      assistant('c', [tool('three'), text('Final answer')]),
    ],
  };
  const original = structuredClone(turn);
  const summary = summarizeTurn(turn);
  assert.deepEqual(
    summary.assistant?.parts.map((part) => part.type),
    [
      'text',
      'data-tool-summary',
      'data-tool-summary',
      'text',
      'data-tool-summary',
      'text',
    ],
  );
  assert.deepEqual(
    summary.assistant?.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text),
    ['First update', 'Second update', 'Final answer'],
  );
  const calls = summaries(summary.assistant!.parts);
  assert.deepEqual(
    calls.map((item) => item.toolCallId),
    ['one', 'two', 'three'],
  );
  assert.equal(calls[0].name, 'read_file');
  assert.equal(calls[0].category, 'read');
  assert.equal(calls[0].displayDescription, 'example.txt');
  assert.doesNotMatch(
    JSON.stringify(summary),
    /hidden reasoning|large result|"input"|"output"/,
  );
  assert.deepEqual(findToolCall(turn.messages, 'two'), tool('two'));
  assert.equal(findToolCall(turn.messages, 'missing'), undefined);
  assert.deepEqual(turn, original);
});

test('live thinking follows only the active assistant message and its current part', () => {
  const reasoning: Part = { type: 'reasoning', state: 'streaming', text: '' };
  const active = assistant('stored', [reasoning]);
  active.metadata = { reconciledMessageIds: ['live'] };
  const turns = [
    {
      id: 'turn',
      messages: [assistant('older', [reasoning]), active],
    },
  ];
  const state = () => activeTurnState(turns, 'live', 'running');
  assert.deepEqual(state(), { activeTurnId: 'turn', thinking: true });
  for (const status of [
    'pending',
    'success',
    'failed',
    'suspended',
    'canceled',
  ] as const)
    assert.equal(activeTurnState(turns, 'live', status).thinking, false);
  assert.deepEqual(activeTurnState(turns, null, 'running'), {
    activeTurnId: null,
    thinking: false,
  });
  active.parts = [{ ...reasoning, text: 'Private content' }];
  assert.equal(state().thinking, true);
  active.parts = [{ ...reasoning, state: 'done' }];
  assert.equal(state().thinking, false);
  for (const next of [
    text('answer'),
    tool('one'),
    { type: 'step-start' } as const,
  ]) {
    active.parts = [reasoning, next];
    assert.equal(state().thinking, false);
  }
});

test('reasoning creates no groups and cannot change the revision of tool details', () => {
  const thinking: Part = {
    type: 'reasoning',
    text: 'Thinking',
    state: 'streaming',
  };
  const turn = { id: 'turn', messages: [assistant('a', [thinking])] };
  const initial = summarizeTurn(turn);
  assert.equal(initial.assistant, null);
  assert.equal(initial.hasDetails, false);
  const finishedThinking: Part = { ...thinking, state: 'done' };
  const next = {
    ...turn,
    messages: [
      assistant('a', [
        finishedThinking,
        tool('one'),
        text('Visible'),
        tool('two'),
      ]),
    ],
  };
  const [first, second] = summaries(summarizeTurn(next).assistant!.parts);
  assert.equal(first.toolCallId, 'one');
  assert.equal(first.state, 'output-available');
  const changed = {
    ...next,
    messages: [
      assistant('a', [
        { ...thinking, text: 'Different thought' },
        next.messages[0].parts[1],
        text('Changed text'),
        tool('two', 'new result'),
      ]),
    ],
  };
  const [unchangedFirst, changedSecond] = summaries(
    summarizeTurn(changed).assistant!.parts,
  );
  assert.equal(unchangedFirst.revision, first.revision);
  assert.notEqual(changedSecond.revision, second.revision);
});

test('provider bookkeeping does not invalidate a tool preview or resend the turn', () => {
  const project = (part: Part) => {
    const turn = summarizeTurn({
      id: 'turn',
      messages: [assistant('a', [part])],
    });
    return {
      turn: turn.revision,
      call: summaries(turn.assistant!.parts)[0].revision,
    };
  };
  const completed = {
    type: 'tool-read_file',
    toolCallId: 'read-1',
    state: 'output-available',
    input: { path: 'probe.txt' },
    output: 'contents',
  } as const;
  const saved = {
    ...completed,
    callProviderMetadata: { mastra: { tokenEstimate: { tokens: 13 } } },
    resultProviderMetadata: { mastra: { tokenEstimate: { tokens: 21 } } },
  };
  const initial = project(completed);
  assert.deepEqual(project(saved), initial);
  const changed: Part[] = [
    { ...saved, input: { path: 'other.txt' } },
    { ...saved, output: 'new contents' },
    { ...saved, preliminary: true },
    { ...saved, approval: { id: 'approval', approved: true } },
    { ...saved, state: 'input-available', output: undefined },
  ];
  for (const part of changed) {
    const next = project(part);
    assert.notEqual(next.call, initial.call);
    assert.notEqual(next.turn, initial.turn);
  }
  const failed = {
    type: 'dynamic-tool',
    toolName: 'lookup',
    toolCallId: 'dynamic',
    state: 'output-error',
    input: {},
    errorText: 'failed',
  } as const;
  assert.deepEqual(
    project({ ...failed, callProviderMetadata: saved.callProviderMetadata }),
    project(failed),
  );
  assert.notEqual(
    project({ ...failed, errorText: 'timeout' }).call,
    project(failed).call,
  );
  assert.notEqual(
    project({ ...failed, toolName: 'other' }).call,
    project(failed).call,
  );
});

test('tool states update without leaking error or approval payloads', () => {
  const failed: Part = {
    type: 'tool-command',
    toolCallId: 'failed',
    state: 'output-error',
    input: {},
    errorText: 'private error',
  };
  const pending: Part = {
    type: 'tool-command',
    toolCallId: 'pending',
    state: 'input-available',
    input: { secret: 'hidden' },
  };
  const snapshot = (parts: Part[]) =>
    summarizeTurn({ id: 'turn', messages: [assistant('a', parts)] });
  assert.deepEqual(
    summaries(snapshot([failed, pending]).assistant!.parts).map(
      (item) => item.state,
    ),
    ['output-error', 'input-available'],
  );
  assert.equal(
    summaries(snapshot([tool('error', { ok: false })]).assistant!.parts)[0]
      .state,
    'output-error',
  );
  assert.doesNotMatch(
    JSON.stringify(snapshot([failed, pending])),
    /private error|secret|hidden/,
  );
});

test('tool summaries classify mixed results before any detail is loaded', () => {
  const completed = (
    id: string,
    output: unknown,
  ): UIMessage['parts'][number] => ({
    type: 'tool-read_file',
    toolCallId: id,
    state: 'output-available',
    input: {},
    output,
  });
  const summary = summarizeTurn({
    id: 'turn',
    messages: [
      {
        id: 'assistant',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'Still considering', state: 'streaming' },
          completed('success', { ok: true }),
          {
            type: 'dynamic-tool',
            toolName: 'issue',
            toolCallId: 'dynamic-success',
            state: 'output-available',
            input: { command: 'view 1' },
            output: { issue: { id: 1, state: 'in_progress' } },
          },
          completed('object-error', { ok: false }),
          completed('json-error', JSON.stringify({ isError: true })),
          {
            type: 'tool-read_file',
            toolCallId: 'thrown-error',
            state: 'output-error',
            input: {},
            errorText: 'private failure detail',
          },
          {
            type: 'tool-read_file',
            toolCallId: 'denied',
            state: 'output-denied',
            input: {},
            approval: { id: 'approval', approved: false },
          },
          {
            type: 'tool-read_file',
            toolCallId: 'preparing',
            state: 'input-streaming',
            input: {},
          },
          {
            type: 'tool-read_file',
            toolCallId: 'executing',
            state: 'input-available',
            input: {},
          },
        ],
      },
    ],
  });
  const calls = summaries(summary.assistant!.parts);
  assert.deepEqual(
    calls.map((call) => call.state),
    [
      'output-available',
      'output-available',
      'output-error',
      'output-error',
      'output-error',
      'output-denied',
      'input-streaming',
      'input-available',
    ],
  );
  assert.equal(calls[1].name, 'issue');
  assert.equal(calls[1].displayDescription, 'view 1');
  assert.doesNotMatch(
    JSON.stringify(summary),
    /private failure detail|Still considering/,
  );
});

test('a repeated call keeps its first position with its latest state and details', () => {
  const pending: Part = {
    type: 'tool-read_file',
    toolCallId: 'same',
    state: 'input-available',
    input: {},
  };
  const messages = [
    assistant('a', [pending, text('progress')]),
    assistant('b', [tool('same')]),
  ];
  const summary = summarizeTurn({ id: 'turn', messages });
  assert.equal(summary.toolCount, 1);
  assert.deepEqual(
    summary.assistant!.parts.map((part) => part.type),
    ['data-tool-summary', 'text'],
  );
  assert.equal(
    summaries(summary.assistant!.parts)[0].state,
    'output-available',
  );
  assert.deepEqual(findToolCall(messages, 'same'), tool('same'));
});

test('force-rendered cards split tool sequences and retain required interaction data', () => {
  const ask: Part = {
    type: 'tool-ask_user',
    toolCallId: 'ask',
    state: 'output-available',
    input: { questions: [{ question: 'Choose one', options: ['A', 'B'] }] },
    output: { answer: 'A' },
  };
  const ui: Part = {
    type: 'tool-intelligent_ui',
    toolCallId: 'ui',
    state: 'input-available',
    input: { html: '<p>Choose</p>', title: 'Panel', waitForResponse: true },
  };
  const auth: Part = {
    type: 'tool-request_authorization',
    toolCallId: 'auth',
    state: 'output-available',
    input: { mcpId: 'test' },
    output: { authorized: true },
  };
  const turn = {
    id: 'turn',
    messages: [
      assistant('a', [
        tool('before'),
        ask,
        tool('between'),
        ui,
        auth,
        tool('after'),
      ]),
    ],
  };
  const summary = summarizeTurn(turn);
  assert.deepEqual(
    summary.assistant?.parts.map((part) => part.type),
    [
      'data-tool-summary',
      ask.type,
      'data-tool-summary',
      ui.type,
      auth.type,
      'data-tool-summary',
    ],
  );
  const visible = summary.assistant!.parts.filter(isToolUIPart);
  assert.equal(visible.length, 3);
  for (const part of visible)
    assert.equal('forceRender' in part && part.forceRender, true);
  assert.deepEqual(visible[0].input, ask.input);
  assert.deepEqual(visible[0].output, ask.output);
  assert.deepEqual(visible[1].input, ui.input);
  const custom = summarizeTurn(
    { id: 'turn', messages: [assistant('a', [tool('custom')])] },
    undefined,
    { forceRender: (name) => name === 'read_file' },
  );
  assert.equal(custom.assistant?.parts[0].type, 'tool-read_file');
  assert.equal(custom.hasDetails, false);
});

test('large media and ordinary results produce small summaries with lazy authenticated URLs', () => {
  const data = 'A'.repeat(4 * 1024 * 1024);
  const image: Part = {
    type: 'tool-image_gen',
    toolCallId: 'image',
    state: 'output-available',
    input: {
      prompt: 'private prompt',
      ref_images: [`data:image/png;base64,${data}`],
    },
    output: {
      ok: true,
      content: [
        { type: 'text', text: 'Saved' },
        { type: 'image', mimeType: 'image/png', data },
      ],
    },
  };
  const speech: Part = {
    type: 'tool-speech',
    toolCallId: 'speech',
    state: 'output-available',
    input: {
      input: 'Hello',
      reference_audio: `data:audio/wav;base64,${data}`,
      reference_text: 'private reference',
    },
    output: {
      ok: true,
      content: [{ type: 'audio', mimeType: 'audio/wav', data }],
    },
  };
  const turn = {
    id: 'turn/id',
    messages: [
      assistant('a/id', [tool('large', data), image, speech, text('Done')]),
    ],
  };
  const summary = summarizeTurn(turn, 'cursor/value', {
    threadId: 'thread/id',
  });
  const serialized = JSON.stringify(summary);
  assert.ok(Buffer.byteLength(serialized) < 2500);
  assert.doesNotMatch(serialized, /base64|private reference|AAAA/);
  const media = summary.assistant!.parts.filter(isToolUIPart);
  const output = media[0].output as { content: { url: string }[] };
  assert.equal(
    output.content[0].url,
    '/api/threads/thread%2Fid/turns/turn%2Fid/media?messageId=a%2Fid&toolCallId=image&contentIndex=1&cursor=cursor%2Fvalue',
  );
  assert.deepEqual(media[1].input, { input: 'Hello' });
  const saved = summarizeTurn(
    {
      ...turn,
      messages: [
        assistant('a', [
          {
            ...image,
            output: {
              ok: true,
              file_path: 'outputs/image.png',
              content: [{ type: 'image', mimeType: 'image/png', data }],
            },
          } as Part,
        ]),
      ],
    },
    undefined,
    { threadId: 'thread' },
  );
  const savedOutput = saved.assistant!.parts.filter(isToolUIPart)[0].output as {
    content: { url: string }[];
  };
  assert.equal(
    savedOutput.content[0].url,
    '/api/threads/thread/files/raw?path=outputs%2Fimage.png',
  );
});

test('user boundaries preserve distinct user messages and keep calls scoped', () => {
  const user = (id: string): UIMessage => ({
    id,
    role: 'user',
    parts: [text(id)],
  });
  const turns = groupTurns([
    user('one'),
    assistant('a', [tool('a')]),
    user('two'),
    assistant('b', [tool('b')]),
  ]);
  const turnsSummary = turns.map((turn) => summarizeTurn(turn));
  assert.deepEqual(
    turnsSummary.map((turn) => turn.user?.id),
    ['one', 'two'],
  );
  assert.deepEqual(
    turnsSummary.map((turn) =>
      summaries(turn.assistant!.parts).map((call) => call.toolCallId),
    ),
    [['a'], ['b']],
  );
});

test('streaming text updates reuse the unchanged large tool digest for calls and turn revisions', () => {
  let serialized = 0;
  const output = {
    get payload() {
      serialized++;
      return 'A'.repeat(1024 * 1024);
    },
  };
  const large = tool('large', output);
  const first = summarizeTurn({
    id: 'turn',
    messages: [assistant('a', [large, text('First')])],
  });
  assert.equal(
    serialized,
    1,
    'call and message revisions share the part digest',
  );
  const second = summarizeTurn({
    id: 'turn',
    messages: [assistant('a', [large, text('Second')])],
  });
  assert.equal(
    serialized,
    1,
    'text deltas never reserialize unchanged tool output',
  );
  assert.notEqual(first.revision, second.revision);
  assert.equal(
    summaries(first.assistant!.parts)[0].revision,
    summaries(second.assistant!.parts)[0].revision,
  );
});

test('streaming text updates reuse lightweight media projections without parsing saved base64 again', (t) => {
  const output = JSON.stringify({
    ok: true,
    content: [
      { type: 'image', mimeType: 'image/png', data: 'A'.repeat(1024 * 1024) },
    ],
  });
  let parsed = 0;
  const original = JSON.parse;
  t.mock.method(JSON, 'parse', (...args: Parameters<typeof JSON.parse>) => {
    if (args[0] === output) parsed++;
    return original(...args);
  });
  const image: Part = {
    type: 'tool-image_gen',
    toolCallId: 'image',
    state: 'output-available',
    input: {},
    output,
  };
  const first = summarizeTurn(
    { id: 'turn', messages: [assistant('a', [image, text('First')])] },
    undefined,
    { threadId: 'thread' },
  );
  const second = summarizeTurn(
    { id: 'turn', messages: [assistant('a', [image, text('Second')])] },
    undefined,
    { threadId: 'thread' },
  );
  assert.equal(parsed, 1);
  assert.equal(first.assistant?.parts[0], second.assistant?.parts[0]);
  assert.doesNotMatch(JSON.stringify(second), /AAAA/);
});

test('dynamic inputs use bounded display fields, other arguments and task results stay private', () => {
  const messages = [
    assistant('a', [
      {
        type: 'dynamic-tool',
        toolName: 'web_search',
        toolCallId: 'web',
        state: 'input-available',
        input: { query: 'x'.repeat(1000), token: 'secret' },
      },
      {
        type: 'tool-video_gen',
        toolCallId: 'video',
        state: 'input-available',
        input: { prompt: 'a fox', media: [{ url: 'private-reference' }] },
      },
      {
        type: 'data-background-task-completed',
        data: { taskId: 'bg', toolName: 'exec', result: 'private-result' },
      },
      {
        type: 'dynamic-tool',
        toolName: 'mcp__service__lookup',
        toolCallId: 'other',
        state: 'input-available',
        input: { password: 'secret' },
      },
    ]),
  ];
  const parts = summarizeTurn({ id: 'turn', messages }).assistant!.parts;
  const [search, other] = summaries(parts);
  assert.equal(search.category, 'search');
  assert.equal(search.displayDescription.length, 240);
  assert.equal(other.displayDescription, '');
  assert.ok(
    'displayDescription' in parts[1] && parts[1].displayDescription === 'a fox',
  );
  assert.doesNotMatch(
    JSON.stringify(parts),
    /secret|private-result|private-reference/,
  );
});

test('write_stdin polls report a successful read even when the command exits nonzero', () => {
  const output = { output: '', status: 'completed', exit_code: 1 };
  const stdin = (
    id: string,
    input: object,
    result: unknown = output,
  ): Part => ({
    type: 'tool-write_stdin',
    toolCallId: id,
    state: 'output-available',
    input: { session_id: 'task', ...input },
    output: result,
  });
  const summary = summarizeTurn({
    id: 'turn',
    messages: [
      assistant('a', [
        stdin('poll', { chars: '', terminate: false }),
        stdin('omitted', {}, JSON.stringify(output)),
        stdin(
          'foreground',
          { session_id: 42, chars: '' },
          { output: '', exit_code: 1 },
        ),
        stdin('send', { chars: '\n' }),
        stdin('terminate', { chars: '', terminate: true }),
        stdin('failed', {}, { status: 'failed' }),
        stdin('timeout', {}, { status: 'timed_out' }),
        stdin('error', {}, { ...output, isError: true }),
      ]),
    ],
  });
  assert.deepEqual(
    summaries(summary.assistant!.parts).map(({ toolCallId, state }) => [
      toolCallId,
      state,
    ]),
    [
      ['poll', 'output-available'],
      ['omitted', 'output-available'],
      ['foreground', 'output-available'],
      ['send', 'output-error'],
      ['terminate', 'output-error'],
      ['failed', 'output-error'],
      ['timeout', 'output-error'],
      ['error', 'output-error'],
    ],
  );
});

test('command exit codes, execution labels and error state survive the projection', () => {
  const parts = [
    tool('one', { exit_code: 1 }),
    {
      type: 'tool-exec_command',
      toolCallId: 'two',
      state: 'output-available',
      input: { cmd: 'false' },
      output: { exit_code: 1 },
    },
    {
      type: 'tool-exec',
      toolCallId: 'three',
      state: 'input-available',
      input: { code: 'await tools.read_file({path:"private-path"})' },
    },
    {
      type: 'dynamic-tool',
      toolName: 'mcp__search_service__write_file',
      toolCallId: 'four',
      state: 'input-available',
      input: { path: 'saved.txt', content: 'private-content' },
    },
    {
      type: 'tool-web_fetch',
      toolCallId: 'five',
      state: 'input-available',
      input: { url: 'https://example.com/page?token=private-token' },
    },
  ] satisfies Part[];
  const summary = summarizeTurn({
    id: 'turn',
    messages: [assistant('a', parts)],
  });
  const calls = summaries(summary.assistant!.parts);
  assert.equal(calls[0].state, 'output-available');
  assert.equal(calls[1].state, 'output-error');
  assert.equal(calls[2].displayDescription, 'read_file');
  assert.equal(calls[3].category, 'write');
  assert.equal(calls[4].displayDescription, 'https://example.com/page');
  assert.doesNotMatch(JSON.stringify(summary), /private-/);
});
