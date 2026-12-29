import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import {
  createMockModel,
  MastraLanguageModelV2Mock,
} from '@mastra/core/test-utils/llm-mock';
import { Memory } from '@mastra/memory';
import { ProviderModel } from '@aime/db';
import { emptyModelDefaults, modelInputSchema } from '@aime/shared/providers';
import type { ChatSettings, ChatUsage } from '@aime/shared/threads';
import type { DataSource } from 'typeorm';
import { LanguageModelService } from '../models/language-model.js';
import type { ProviderService } from '../providers/service.js';
import { ContextBudget } from './context-compaction.js';
import { createChatRunner } from './runner.js';
import { getChatUsage } from './usage.js';

const usage = (totalTokens?: number): ChatUsage => ({
  model: 'provider/model',
  maxTokens: 1000,
  totalTokens,
});

test('chat usage and compaction share the 256k fallback until a model limit is set', async () => {
  const model = modelInputSchema.parse({ id: 'custom', name: 'Custom' });
  const models = new LanguageModelService(
    {
      manager: {
        findOneBy: async (entity: unknown) =>
          entity === ProviderModel ? model : null,
      },
    } as unknown as DataSource,
    {
      getDefaults: async () => emptyModelDefaults,
      getProviderInstance: async () => ({
        type: 'openai',
        languageModel: () => ({}),
      }),
    } as unknown as ProviderService,
  );
  const resolve = () =>
    models.getLanguageModel('alice', {
      model: 'provider/custom',
      reasoningEffort: 'auto',
    });
  const budget = await ContextBudget.load(undefined, 'thread', null);
  const resolved = await resolve();
  assert.equal(model.limitContext, null);
  assert.equal(resolved.maxContextTokens, 256_000);
  assert.equal(resolved.maxOutputTokens, undefined);
  budget.setLimit(resolved.maxContextTokens);
  const counts = {
    inputTokens: 204_798,
    outputTokens: 1,
    totalTokens: 204_799,
  };
  const usage = getChatUsage(counts, resolved);
  assert.equal(usage.maxTokens, 256_000);
  await budget.record(usage);
  assert.equal(budget.shouldCompact, false);
  await budget.record({ ...usage, totalTokens: 204_800 });
  assert.equal(budget.shouldCompact, true);

  model.limitContext = 512_000;
  const updated = await resolve();
  assert.equal(getChatUsage(counts, updated).maxTokens, 512_000);
  budget.setLimit(updated.maxContextTokens);
  assert.equal(budget.shouldCompact, false);
});

test('context budget preserves valid usage across failures/reopens and consumes it durably', async () => {
  const storage = new InMemoryStore();
  const store = await storage.getStore('threadState');
  const budget = await ContextBudget.load(store, 'thread', usage(799));
  budget.setLimit(1000);
  assert.equal(budget.shouldCompact, false);
  await budget.record(usage(800));
  assert.equal(budget.shouldCompact, true);
  await budget.record(usage());
  await budget.record(usage(NaN));
  const reopened = await ContextBudget.load(store, 'thread', usage());
  reopened.setLimit(1000);
  assert.equal(reopened.shouldCompact, true);
  reopened.setLimit(2000);
  assert.equal(
    reopened.shouldCompact,
    false,
    'new larger model capacity applies',
  );
  reopened.setLimit(500);
  assert.equal(
    reopened.shouldCompact,
    true,
    'new smaller model capacity applies',
  );
  for (const limit of [undefined, 0, NaN, Infinity]) {
    reopened.setLimit(limit);
    assert.equal(reopened.shouldCompact, false);
  }
  await reopened.consume();
  const consumed = await ContextBudget.load(
    store,
    'thread',
    usage(900),
    async () => {
      assert.fail('consumed usage must not be recovered from history');
    },
  );
  consumed.setLimit(1000);
  assert.equal(
    consumed.shouldCompact,
    false,
    'old metadata must not revive consumed usage',
  );
  const legacy = await ContextBudget.load(
    store,
    'legacy',
    usage(),
    async () => ({ totalTokens: 800 }),
  );
  legacy.setLimit(1000);
  assert.equal(
    legacy.shouldCompact,
    true,
    'legacy failed runs recover their last valid usage',
  );
  await consumed.record(usage(900));
  assert.equal(
    consumed.shouldCompact,
    true,
    'a fresh high usage measurement can trigger again',
  );
});

async function until(check: () => boolean) {
  for (let i = 0; i < 1000; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('context compaction did not settle');
}

test('manual compaction restores five distinct successful activations across reopens', async (t) => {
  const root = await mkdtemp('/tmp/compacted-skills-');
  const directory = (name: string) => `${root}/.agents/skills/${name}`;
  const install = async (name: string, body = `BODY_${name}`) => {
    await mkdir(directory(name), { recursive: true });
    await writeFile(
      `${directory(name)}/SKILL.md`,
      `---\nname: ${name}\ndescription: Test skill\n---\n${body}`,
    );
  };
  const names = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
  await Promise.all(names.map((name) => install(name)));
  const storage = new InMemoryStore();
  const mastra = new Mastra({ storage, logger: false });
  const memory = new Memory({ storage, options: { generateTitle: false } });
  const prompts: string[] = [];
  const model = createMockModel({
    mockText:
      '<observations>\nDate: Oct 16, 2026\n- SUMMARY_FOR_SKILLS\n</observations>',
    spyStream: ({ prompt }) => {
      const text = JSON.stringify(prompt);
      if (!text.includes('You are the memory consciousness'))
        prompts.push(text);
    },
  });
  const runner = createChatRunner(
    mastra,
    {
      getLanguageModel: async () => ({
        model,
        reference: 'mock/skills',
        providerOptions: {},
        supportsImages: false,
        toolCall: true,
      }),
    } as unknown as LanguageModelService,
    root,
  );
  const thread = await memory.createThread({
    resourceId: 'user:alice',
    metadata: {
      createdBy: 'alice',
      workspace: await runner.createWorkspace('alice'),
    },
  });
  const target = { threadId: thread.id, resourceId: thread.resourceId };
  const settings = { model: 'mock/skills', reasoningEffort: 'auto' } as const;
  let calls = 0;
  const activation = (
    name: string,
    toolName = 'skill',
    result = 'OLD_SKILL_TEXT',
    isError = false,
  ) => ({
    type: 'tool-invocation' as const,
    toolInvocation: {
      state: 'result' as const,
      toolName,
      toolCallId: `call-${++calls}`,
      args: { name },
      result,
      isError,
    },
  });
  await memory.saveMessages({
    messages: [
      {
        id: 'old-tools',
        ...target,
        role: 'assistant',
        createdAt: new Date('2026-10-01'),
        content: {
          format: 2,
          parts: [
            ...names.slice(0, 5).map((name) => activation(name)),
            activation(`${directory('one')}/SKILL.md`),
            activation('six'),
            activation('seven', 'skill_read'),
            activation('seven', 'skill_search'),
            activation(
              'seven',
              'skill',
              'Skill "seven" not found. Available skills: one',
            ),
            activation('seven', 'skill', 'Failed', true),
          ],
        },
      },
      // The skill can predate the page that the UI loads when opening a thread.
      ...Array.from({ length: 81 }, (_, index) => ({
        ...target,
        id: `later-${index}`,
        createdAt: new Date(Date.parse('2026-10-02') + index),
        role: 'user' as const,
        content: {
          format: 2 as const,
          parts: [{ type: 'text' as const, text: 'Continue' }],
        },
      })),
    ],
  });
  const errors: unknown[] = [];
  let finished = 0;
  const open = () =>
    runner.open({
      thread,
      settings,
      onEvent(event) {
        if (event.type === 'error') errors.push(event.error);
        if (event.type === 'status' && event.status === 'success') finished++;
      },
    });
  let session = await open();
  t.after(async () => {
    await session.close();
    await mastra.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  async function send(id: string) {
    const before = finished;
    await session.send({
      ...settings,
      id,
      createdBy: 'alice',
      isImmediate: false,
      parts: [{ type: 'text', text: id }],
    });
    await until(() => finished > before || errors.length > 0);
    assert.deepEqual(errors, []);
    const prompt = prompts.at(-1)!;
    assert.match(prompt, /SUMMARY_FOR_SKILLS/);
    assert.doesNotMatch(prompt, /OLD_SKILL_TEXT/);
    assert.ok(prompt.indexOf('BODY_') < prompt.indexOf(id));
    return prompt.match(/BODY_\w+/g);
  }
  assert.deepEqual(await session.compact(), { observed: true });
  assert.deepEqual(await send('continue01'), [
    'BODY_three',
    'BODY_four',
    'BODY_five',
    'BODY_one',
    'BODY_six',
  ]);
  await session.close();
  await install('one', 'BODY_updated');
  await rm(directory('six'), { recursive: true });
  session = await open();
  assert.deepEqual(await send('continue02'), [
    'BODY_three',
    'BODY_four',
    'BODY_five',
    'BODY_updated',
  ]);
  await memory.saveMessages({
    messages: [
      {
        ...target,
        id: 'recent-tools',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [
            activation('four', 'skill', 'LIVE_four'),
            activation('seven', 'skill', 'LIVE_seven'),
          ],
        },
      },
    ],
  });
  // The live results already supply four and seven. Seven evicts three.
  assert.deepEqual(await send('continue03'), ['BODY_five', 'BODY_updated']);
  assert.match(prompts.at(-1)!, /LIVE_four.*LIVE_seven/);
  assert.deepEqual(await session.compact(), { observed: true });
  assert.deepEqual(await send('continue04'), [
    'BODY_five',
    'BODY_updated',
    'BODY_four',
    'BODY_seven',
  ]);
  assert.doesNotMatch(prompts.at(-1)!, /LIVE_/);
  const stored = await memory.recall({ ...target, perPage: false });
  assert.doesNotMatch(JSON.stringify(stored.messages), /BODY_/);
});

for (const scenario of [
  'tool-loop',
  'skill-loop',
  'model-change',
  'below-limit',
  'observer-failure',
  'reopen',
  'legacy-usage',
  '30k',
  'configured-threshold',
  'raised-threshold',
  'threshold-change',
  'threshold-increase',
] as const) {
  test(
    `runner context compaction: ${scenario}`,
    { timeout: 25000 },
    async (t) => {
      const root = await mkdtemp('/tmp/context-compaction-');
      if (scenario === 'skill-loop') {
        const directory = `${root}/.agents/skills/workflow`;
        await mkdir(`${directory}/references`, { recursive: true });
        await writeFile(
          `${directory}/SKILL.md`,
          '---\nname: workflow\ndescription: Test workflow\n---\nWORKFLOW_INSTRUCTIONS',
        );
        await writeFile(`${directory}/references/guide.md`, 'GUIDE_CONTENT');
      }
      const storage = new InMemoryStore();
      const mastra = new Mastra({ storage, logger: false });
      const memory = new Memory({ storage, options: { generateTitle: false } });
      const order: string[] = [];
      const prompts: string[] = [];
      const errors: unknown[] = [];
      const eventTypes: string[] = [];
      const authors: string[] = [];
      const modelReferences: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let actors = 0;
      let finished = 0;
      let firstToolVisible = false;
      const customThreshold = [
        'configured-threshold',
        'raised-threshold',
        'threshold-change',
        'threshold-increase',
      ].includes(scenario);
      const initialThreshold =
        scenario === 'configured-threshold' || scenario === 'threshold-increase'
          ? 1000
          : customThreshold
            ? 100_000
            : 30_000;
      let messageCompressionTokens = initialThreshold;
      const model = new MastraLanguageModelV2Mock({
        doStream: async ({ prompt }) => {
          const serialized = JSON.stringify(prompt);
          const observer = serialized.includes(
            'You are the memory consciousness',
          );
          if (observer) {
            order.push('observer');
            if (scenario === 'observer-failure')
              throw new Error('Observer unavailable');
          } else {
            prompts.push(serialized);
            order.push(`actor-${++actors}`);
          }
          const tool = !observer && actors <= 2;
          const totalTokens = observer
            ? 50
            : actors === 1
              ? scenario === 'below-limit'
                ? 799
                : 800
              : 100;
          return {
            stream: new ReadableStream({
              async start(controller) {
                if (scenario === 'skill-loop' && tool && actors === 1)
                  controller.enqueue({
                    type: 'tool-call',
                    toolCallId: 'activate-workflow',
                    toolName: 'skill',
                    input: JSON.stringify({ name: 'workflow' }),
                  });
                else if (tool)
                  controller.enqueue({
                    type: 'tool-call',
                    toolCallId: `clock-${actors}`,
                    toolName: 'curr_time',
                    input: '{}',
                  });
                else {
                  controller.enqueue({ type: 'text-start', id: 'text' });
                  controller.enqueue({
                    type: 'text-delta',
                    id: 'text',
                    delta: observer
                      ? '<observations>\nDate: Oct 16, 2026\n- User requested the time. SUMMARY_AFTER_COMPACTION.\n</observations>'
                      : 'Done',
                  });
                  controller.enqueue({ type: 'text-end', id: 'text' });
                }
                // New input can preempt reasoning-only requests before usage is recorded.
                if (scenario === 'model-change' && actors === 1) await gate;
                controller.enqueue({
                  type: 'finish',
                  finishReason: tool ? 'tool-calls' : 'stop',
                  usage: {
                    inputTokens: totalTokens - 1,
                    outputTokens: 1,
                    totalTokens,
                  },
                });
                controller.close();
              },
            }),
          };
        },
      });
      const settings: ChatSettings = {
        model: 'provider/model',
        reasoningEffort: 'auto',
      };
      const runner = createChatRunner(
        mastra,
        {
          getLanguageModel: async (_user: string, selected: ChatSettings) => ({
            model,
            reference: selected.model,
            providerOptions: {},
            supportsImages: false,
            toolCall: true,
            maxContextTokens:
              scenario === '30k' || customThreshold
                ? undefined
                : scenario === 'model-change' &&
                    selected.model === settings.model
                  ? 2000
                  : 1000,
          }),
        } as unknown as LanguageModelService,
        root,
        undefined,
        undefined,
        undefined,
        {
          record: async (row) => {
            authors.push(row.userId);
            modelReferences.push(row.modelReference);
            if (scenario === 'threshold-change')
              messageCompressionTokens = 1000;
          },
          ...(scenario === 'legacy-usage'
            ? { latestThreadUsage: async () => ({ totalTokens: 800 }) }
            : {}),
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => messageCompressionTokens,
      );
      const workspace = await runner.createWorkspace('alice');
      const thread = await memory.createThread({
        resourceId: 'user:alice',
        title: 'Context budget',
        metadata: {
          createdBy: 'alice',
          workspace,
          ...(scenario === 'reopen' ? { usage: usage(800) } : {}),
        },
      });
      if (
        scenario === 'reopen' ||
        scenario === 'legacy-usage' ||
        scenario === '30k' ||
        customThreshold
      )
        await memory.saveMessages({
          messages: [
            {
              id: 'old-message',
              threadId: thread.id,
              resourceId: thread.resourceId,
              role: 'user',
              createdAt: new Date('2026-10-01'),
              content: {
                format: 2,
                parts: [
                  {
                    type: 'text',
                    text:
                      scenario === 'configured-threshold'
                        ? 'OLD_CONTEXT '.repeat(1000)
                        : scenario === '30k' || customThreshold
                          ? 'OLD_CONTEXT '.repeat(18000)
                          : 'OLD_CONTEXT to be compressed.',
                  },
                ],
              },
            },
          ],
        });
      const session = await runner.open({
        thread,
        settings,
        onEvent: (event) => {
          eventTypes.push(event.type);
          if (
            event.type === 'message' &&
            event.message.parts.some(
              (part) => 'toolCallId' in part && part.toolCallId === 'clock-1',
            )
          )
            firstToolVisible = true;
          if (event.type === 'error') errors.push(event.error);
          if (event.type === 'usage') finished++;
        },
      });
      t.after(async () => {
        release();
        await session.close();
        await mastra.shutdown();
        await rm(root, { recursive: true, force: true });
      });
      if (scenario === 'threshold-increase') messageCompressionTokens = 100_000;
      await session.send({
        ...settings,
        id: 'input01',
        createdBy: 'alice',
        isImmediate: false,
        parts: [
          { type: 'text', text: 'Get the time twice. ORIGINAL_USER_REQUEST.' },
        ],
      });
      if (scenario === 'model-change') {
        await until(() => firstToolVisible);
        await session.send({
          ...settings,
          model: 'provider/second',
          id: 'input02',
          createdBy: 'bob',
          isImmediate: true,
          parts: [{ type: 'text', text: 'Continue with the second model.' }],
        });
        release();
      }
      try {
        await until(() => finished >= 3 || errors.length > 0);
      } catch (error) {
        assert.fail(
          `${String(error)}; ${JSON.stringify({ order, finished, eventTypes })}`,
        );
      }
      if (scenario === 'observer-failure') {
        assert.ok(errors.length);
        assert.equal(
          actors,
          1,
          'must stop before the next actor request when compression fails',
        );
        const budget = await ContextBudget.load(
          await storage.getStore('threadState'),
          thread.id,
          null,
        );
        budget.setLimit(1000);
        assert.equal(
          budget.shouldCompact,
          true,
          'failed observation must remain retryable',
        );
      } else {
        assert.deepEqual(errors, []);
        if (
          scenario === 'below-limit' ||
          scenario === 'raised-threshold' ||
          scenario === 'threshold-increase'
        )
          assert.deepEqual(order, ['actor-1', 'actor-2', 'actor-3']);
        else if (
          scenario === 'tool-loop' ||
          scenario === 'skill-loop' ||
          scenario === 'model-change' ||
          scenario === 'threshold-change'
        ) {
          assert.deepEqual(order, [
            'actor-1',
            'observer',
            'actor-2',
            'actor-3',
          ]);
          assert.match(prompts[1], /SUMMARY_AFTER_COMPACTION/);
          assert.doesNotMatch(prompts[1], /ORIGINAL_USER_REQUEST/);
          if (scenario === 'threshold-change') {
            assert.match(prompts[0], /OLD_CONTEXT/);
            assert.doesNotMatch(prompts[1], /OLD_CONTEXT/);
          }
          assert.match(
            prompts[2],
            /clock-2/,
            'tool results after compaction remain in the live context',
          );
          assert.doesNotMatch(
            prompts[2],
            /clock-1/,
            'observed tool results do not return',
          );
          if (scenario === 'skill-loop') {
            assert.doesNotMatch(prompts[0], /WORKFLOW_INSTRUCTIONS/);
            for (const prompt of prompts.slice(1)) {
              assert.equal(prompt.split('WORKFLOW_INSTRUCTIONS').length - 1, 1);
              assert.match(prompt, /references\/guide.md/);
              assert.doesNotMatch(prompt, /GUIDE_CONTENT/);
            }
            assert.doesNotMatch(prompts[2], /activate-workflow/);
            assert.ok(
              prompts[2].indexOf('SUMMARY_AFTER_COMPACTION') <
                prompts[2].indexOf('WORKFLOW_INSTRUCTIONS'),
            );
          }
          if (scenario === 'model-change') {
            assert.deepEqual(modelReferences, [
              'provider/model',
              'provider/second',
              'provider/second',
            ]);
            assert.deepEqual(authors, ['alice', 'bob', 'bob']);
            assert.match(prompts[2], /model named second/);
          }
        } else {
          assert.equal(
            order[0],
            'observer',
            'compress history before the first request',
          );
          assert.match(prompts[0], /SUMMARY_AFTER_COMPACTION/);
          assert.doesNotMatch(prompts[0], /OLD_CONTEXT/);
        }
      }
      const store = await storage.getStore('memory');
      const record = await store!.getObservationalMemory(
        thread.id,
        thread.resourceId,
      );
      assert.notEqual(
        (
          record?.config?._overrides as
            { observation?: { messageTokens?: number } } | undefined
        )?.observation?.messageTokens,
        1,
      );
      assert.equal(
        (record?.config?.observation as { messageTokens?: number } | undefined)
          ?.messageTokens,
        initialThreshold,
        'runtime thresholds never overwrite the stored configuration snapshot',
      );
    },
  );
}
