import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import type { UIMessage } from 'ai';
import { reconcileThreadMessages } from '@aime/shared/thread-messages';
import { overlappingMessages } from '../../../../../scripts/fixtures/thread-message-overlap.js';
import { ChatMessages } from './chat-messages';
import { ExecuteCommandPreview } from './message-preview/execute-command';
import { i18nOptions } from '@/i18n/config';
import { serializeAttachments } from './message-attachments';

const i18n = createInstance();
await i18n.init({ ...i18nOptions, lng: 'en' });
const render = (messages: UIMessage[], running: boolean) =>
  renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(ChatMessages, {
        messages,
        running,
        activeMessageId: running ? (messages.at(-1)?.id ?? null) : null,
      }),
    ),
  );

test('real chat rendering groups overlapping snapshots once and reveals interrupted text after cancellation', () => {
  const { persisted, draft } = overlappingMessages();
  const live = render([persisted, draft], true);
  assert.equal(live.split('Intermediate findings').length - 1, 1);
  assert.equal(
    live.split(i18n.t('chat.toolChain', { count: 9 })).length - 1,
    1,
  );
  assert.equal(live.split('Not saved yet').length - 1, 1);

  const stopped = reconcileThreadMessages([draft], [persisted], [draft.id]);
  const html = render(stopped, false);
  assert.equal(
    html.split(i18n.t('chat.toolChain', { count: 9 })).length - 1,
    1,
  );
  assert.equal(html.split('Intermediate findings').length - 1, 1);
  assert.equal(html.split('Not saved yet').length - 1, 1);
  assert.ok(html.includes('src="/unsaved.png"'));
});

test('a successful stdin poll keeps the nonzero command exit badge visible', () => {
  const html = renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(ExecuteCommandPreview, {
        part: {
          type: 'tool-write_stdin',
          toolCallId: 'poll',
          state: 'output-available',
          input: { session_id: 'task', chars: '', terminate: false },
          output: { output: '', status: 'completed', exit_code: 1 },
        },
      }),
    ),
  );
  assert.ok(html.includes(i18n.t('chat.command.poll')));
  assert.ok(html.includes(i18n.t('chat.toolDone')));
  assert.ok(!html.includes(i18n.t('chat.toolFailed')));
  assert.match(html, /data-variant="destructive"[^>]*>Exit code 1</);
});

test('user attachments render once below the text bubble, with no XML or path-list text', () => {
  const xml = serializeAttachments([
    {
      path: '/.uploads/one/screen.png',
      size: 2048,
      mimeType: 'image/png',
    },
  ]);
  const html = render(
    [
      {
        id: 'user-upload',
        role: 'user',
        parts: [
          { type: 'text', text: 'Review this screenshot' },
          {
            type: 'file',
            filename: 'screen.png',
            mediaType: 'image/png',
            url: '/screen.png',
          },
          { type: 'text', text: xml },
        ],
      },
    ],
    false,
  );
  assert.ok(
    html.indexOf('Review this screenshot') <
      html.indexOf('data-chat-message-attachments'),
  );
  assert.equal((html.match(/<img /g) ?? []).length, 1);
  assert.ok(!html.includes('2 KB'));
  assert.ok(html.includes('download='));
  assert.ok(html.includes('src="/screen.png"'));
  assert.ok(!html.includes('&lt;attachments&gt;'));
  assert.ok(!html.includes('Uploaded files (workspace paths)'));
  const onlyAttachment = render(
    [{ id: 'only-file', role: 'user', parts: [{ type: 'text', text: xml }] }],
    false,
  );
  assert.ok(onlyAttachment.includes('data-chat-message-attachments'));
  assert.ok(!onlyAttachment.includes('data-chat-message-content'));
});
