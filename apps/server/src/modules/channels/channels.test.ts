import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdtemp,
  readFile,
  writeFile,
  rm,
  realpath,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import type { MessageItem } from 'chat-adapter-weixin';
import { wavFixture } from '../tools/file-content-fixtures.js';
import type { WeixinReply } from '../../mastra/tools/reply-weixin.js';
import { DataSource } from 'typeorm';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { CompositeFilesystem, LocalFilesystem } from '@mastra/core/workspace';
import { RequestContext } from '@mastra/core/request-context';
import type { ToolExecutionContext } from '@mastra/core/tools';
import type { ToolsInput } from '@mastra/core/agent';
import { createDataSource } from '@aime/db';
import {
  channelSettingsSchema,
  telegramSettingsSchema,
  type ChannelScope,
  type ChannelMessage,
  type ChannelTarget,
  type WebhookConnection,
} from '@aime/shared/channels';
import {
  registerTelegramWebhook,
  receiveTelegram,
} from '../../mastra/channels/telegram.js';
import { GroupChatService } from '../group-chats/service.js';
import { createGroupChatRuntime } from '../group-chats/runtime.js';
import { createGroupChatAgent } from '../../mastra/agents/group-chat.js';
import { getAgent } from '../../mastra/agents/index.js';
import { buildAgent } from '../../mastra/agents/factory.js';
import { ThreadService } from '../threads/service.js';
import { ProjectService } from '../projects/service.js';
import { ChannelService } from './service.js';
import { SecretBox } from '../../lib/secret-box.js';
import { LocalApiAccess } from '../auth/local-api.js';
import { WeixinWorker } from './weixin-worker.js';
import type { Auth } from '@aime/auth';
import { createApp } from '../../app.js';
import type { LanguageModelService } from '../models/language-model.js';
import { fakeMemory } from '../../../../../scripts/fixtures/thread-memory.js';
import { sessionStub } from '../../../../../scripts/fixtures/thread-session.js';

const token = '100:offline-test';
const mastra = () =>
  new Mastra({ storage: new InMemoryStore(), logger: false });
function telegramApi(t: TestContext) {
  const registrations = new Map<string, string>();
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      assert.equal(url.origin, 'https://api.telegram.org');
      const method = url.pathname.split('/').pop();
      switch (method) {
        case 'setWebhook': {
          const payload = JSON.parse(String(init?.body));
          assert.deepEqual(payload.allowed_updates, ['message']);
          registrations.set(
            new URL(payload.url).pathname,
            payload.secret_token,
          );
          return Response.json({ ok: true, result: true });
        }
        case 'getMe':
          return Response.json({
            ok: true,
            result: {
              id: Number(url.pathname.split(':')[0].slice(4)),
              is_bot: true,
              first_name: 'Bot',
              username: 'scope_test_bot',
            },
          });
        case 'sendChatAction':
          return Response.json({ ok: true, result: true });
        default:
          throw new Error('Unexpected Telegram method');
      }
    },
  );
  return registrations;
}

function update(
  path: string,
  secret: string,
  messageId = 1,
  sender = 123,
  text = 'hello',
  group = false,
) {
  return new Request('https://example.test' + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': secret,
    },
    body: JSON.stringify({
      update_id: messageId,
      message: {
        message_id: messageId,
        date: 1700000000,
        chat: group
          ? { id: -99, type: 'group', title: 'Room' }
          : { id: 123, type: 'private' },
        from: { id: sender, is_bot: false, first_name: 'Alice' },
        text,
      },
    }),
  });
}

test('official Telegram webhook verifies credentials, sender and awaits native delivery', async (t) => {
  const registrations = telegramApi(t);
  const id = '00000000-0000-4000-8000-000000000001';
  const path = '/api/channels/telegram/' + id + '/webhook';
  await registerTelegramWebhook(id, token, 'https://example.test');
  const secret = registrations.get(path)!;
  const messages: ChannelMessage[] = [];
  const connection = { id, token, senderIds: ['123'] };
  const handle = (request: Request) =>
    receiveTelegram(mastra(), connection, request, async (message) => {
      messages.push(message);
    });
  assert.equal((await handle(update(path, 'invalid'))).status, 403);
  assert.equal((await handle(update(path, secret, 1, 456))).status, 200);
  assert.equal(messages.length, 0);
  assert.equal((await handle(update(path, secret))).status, 200);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, 'hello');
  assert.equal(messages[0].senderId, '123');
  await handle(update(path, secret, 2, 123, 'group conversation', true));
  assert.equal(messages.length, 1);
  await handle(update(path, secret, 3, 123, '@scope_test_bot hello', true));
  assert.equal(messages.length, 2);
  assert.match(messages[1].text, /hello/);
  await assert.rejects(
    receiveTelegram(mastra(), connection, update(path, secret), async () => {
      throw new Error('target offline');
    }),
    /target offline/,
  );
});

test(
  'scoped Telegram webhook through Postgres room and fixed thread targets',
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    const url = process.env.TEST_DATABASE_URL!;
    const schema = 'channels_' + randomBytes(6).toString('hex');
    const options = createDataSource(url).options;
    assert.equal(options.type, 'postgres');
    const db = new DataSource({
      ...options,
      schema,
      extra: { options: '-c search_path=' + schema },
    });
    await db.initialize();
    t.after(async () => {
      try {
        await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await db.destroy();
      }
    });
    await db.query(`CREATE SCHEMA "${schema}";
    CREATE TABLE users(id text PRIMARY KEY,name text,username text,banned boolean DEFAULT false);
    INSERT INTO users(id,name) VALUES ('alice','Alice'),('bob','Bob');
    CREATE TABLE projects(id text PRIMARY KEY,name text,created_by text,metadata jsonb DEFAULT '{}',archived boolean DEFAULT false,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),deleted_at timestamptz);
    CREATE TABLE project_members(project_id text,user_id text,role text,pinned boolean DEFAULT false,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),deleted_at timestamptz);
    INSERT INTO projects(id,created_by) VALUES ('project000000001','alice');
    INSERT INTO project_members(project_id,user_id,role) VALUES ('project000000001','alice','owner'), ('project000000001','bob','member');`);
    const legacyWebhookId = randomUUID();
    const legacySecret = 'pre-migration-secret';
    const runner = db.createQueryRunner();
    try {
      for (const migration of db.migrations
        .filter((m) =>
          /GroupChat|ScopedChannels|WeixinChannel|ChannelAdditionalPrompt|MultipleWebhooks/.test(
            m.constructor.name,
          ),
        )
        .sort((a, b) =>
          a.constructor.name
            .slice(-13)
            .localeCompare(b.constructor.name.slice(-13)),
        )) {
        if (migration.constructor.name.startsWith('MultipleWebhooks')) {
          await runner.query(
            `INSERT INTO channel_connections(id,scope_key,provider,actor_id,external_bot_id,credential,sender_ids,enabled,target,revision,additional_prompt)
            VALUES ($1,'user:bob','webhook','bob',$2,$3,ARRAY['webhook'],true,'room',$4,'Legacy prompt')`,
            [
              legacyWebhookId,
              legacyWebhookId,
              new SecretBox(
                'test-only-encryption-secret',
                'webhook-channel-v1',
              ).seal(legacySecret, legacyWebhookId),
              randomUUID(),
            ],
          );
        }
        await migration.up(runner);
      }
    } finally {
      await runner.release();
    }

    const projects = new ProjectService(db);
    const rooms = new GroupChatService(db, projects);
    const workspace = await realpath(
      await mkdtemp(join(tmpdir(), 'weixin-channel-test-')),
    );
    t.after(() => rm(workspace, { recursive: true, force: true }));
    let compositeProject = false;
    const memory = fakeMemory();
    const accepted: { threadId: string; text: string }[] = [];
    let failNext = false;
    const threads = new ThreadService(
      memory.memory,
      {
        async createWorkspace() {
          return workspace;
        },
        async personalSharedDirectory() {
          return workspace;
        },
        async projectFilesystem() {
          const local = (path: string) =>
            new LocalFilesystem({ basePath: path, contained: true });
          return compositeProject
            ? new CompositeFilesystem({
                mounts: { '/.uploads': local(join(workspace, '.uploads')) },
              })
            : local(workspace);
        },
        async validate() {},
        async open({ thread }) {
          return sessionStub({
            async send(input) {
              if (failNext) {
                failNext = false;
                throw new Error('target offline');
              }
              assert.equal(input.parts[0].type, 'text');
              accepted.push({
                threadId: thread.id,
                text: input.parts
                  .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                  .join('\n\n'),
              });
            },
          });
        },
      },
      projects,
    );
    t.after(() => threads.shutdown());
    createGroupChatRuntime(rooms, threads);
    const intake = new DataSource({
      type: 'postgres',
      url,
      poolSize: 3,
      extra: { options: '-c search_path=' + schema },
    });
    await intake.initialize();
    t.after(() => intake.destroy());
    const createService = () =>
      new ChannelService(
        intake,
        mastra(),
        rooms,
        threads,
        projects,
        {
          async assertAccess() {},
          async isAdmin(user) {
            return user === 'alice';
          },
        },
        'test-only-encryption-secret',
        db,
      );
    const service = createService();
    const registrations = telegramApi(t);
    const auth = {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const userId = headers.get('x-test-user');
          return userId
            ? { user: { id: userId }, session: { id: 'test' } }
            : null;
        },
      },
    } as unknown as Auth;
    const localApi = new LocalApiAccess(
      'http://127.0.0.1:3000/api',
      async () => true,
    );
    const app = createApp(auth, undefined, {
      localApi,
      threads,
      projects,
      groupChats: rooms,
      channels: service,
      models: {} as LanguageModelService,
      webOrigin: 'https://example.test',
    });
    const readConfig = (
      userId: string,
      scope: ChannelScope,
      origin = 'https://example.test',
    ) =>
      app.request('/api/rpc/channels/get', {
        method: 'POST',
        headers: {
          'x-test-user': userId,
          'content-type': 'application/json',
          origin,
        },
        body: JSON.stringify({ json: { scope } }),
      });
    const create = async (
      scope: ChannelScope,
      botToken: string,
      fixed = false,
    ) => {
      const connection = await service.save(
        'alice',
        scope,
        telegramSettingsSchema.parse({
          enabled: true,
          botToken,
          senderIds: ['123'],
          additionalPrompt: 'Summarize privately.',
          ...(fixed ? { target: { type: 'thread' } } : {}),
        }),
      );
      await service.register('alice', scope, 'https://example.test');
      return connection;
    };
    const send = (path: string, messageId = 1, sender = 123) => {
      const req = update(path, registrations.get(path)!, messageId, sender);
      return app.fetch(req);
    };
    const personal = await create({}, token);
    const project = { projectId: 'project000000001' };
    const team = await create(project, '200:another-offline-bot', true);
    const plugin = { pluginId: 'notebook' };
    const extension = await create(plugin, '300:plugin-offline-bot', true);
    assert.equal((await readConfig('', {})).status, 401);
    assert.equal((await readConfig('bob', project)).status, 403);
    assert.equal(
      (await readConfig('alice', {}, 'https://other.test')).status,
      403,
    );
    assert.deepEqual(
      (await (await readConfig('alice', {})).json()).json,
      personal,
    );
    assert.equal(await service.get('bob', {}), null);
    assert.notEqual(team.id, personal.id);
    assert.equal(JSON.stringify(personal).includes(token), false);
    const [credential] = await db.query(
      'SELECT credential FROM channel_connections WHERE id=$1',
      [personal.id],
    );
    assert.notEqual(credential.credential, token);
    await assert.rejects(create(project, token), { code: 'CONFLICT' });
    await assert.rejects(service.get('bob', project), { code: 'FORBIDDEN' });
    await assert.rejects(service.get('bob', plugin), { code: 'FORBIDDEN' });
    assert.equal((await send(personal.webhookPath, 1, 987)).status, 200);
    assert.equal((await send(personal.webhookPath)).status, 200);
    assert.equal((await send(personal.webhookPath)).status, 200);
    const room = await rooms.openDefault('alice');
    const events = await db.query(
      "SELECT agent_id FROM group_chat_events WHERE room_id=$1 AND kind='messages'",
      [room.id],
    );
    assert.deepEqual(events, []);
    assert.equal(accepted.length, 1);
    assert.equal(
      accepted[0].threadId,
      room.agents.find((agent) => agent.id === room.botAgentId)?.threadId,
    );
    const telegramText = 'Summarize privately.\n\n[Telegram · 123]\nhello';
    assert.equal(accepted[0].text, telegramText);
    assert.equal(
      (await rooms.messages('alice', room.id, { limit: 20 })).messages.length,
      0,
    );
    assert.equal((await send(extension.webhookPath)).status, 200);
    assert.equal((await service.targets.threadOptions('alice', {})).length, 0);
    assert.equal(
      (await service.targets.threadOptions('alice', plugin)).length,
      1,
    );

    const responses = await Promise.all([
      send(team.webhookPath, 2),
      send(team.webhookPath, 3),
      send(team.webhookPath, 3),
    ]);
    assert.deepEqual(
      responses.map((r) => r.status),
      [200, 200, 200],
    );
    const [bound] = await service.targets.threadOptions('alice', project);
    assert.ok(bound);
    assert.deepEqual(
      accepted.slice(2).map((v) => v.threadId),
      [bound.id, bound.id],
    );
    assert.deepEqual((await service.get('alice', project))?.target, {
      type: 'thread',
      threadId: bound.id,
    });
    await assert.rejects(
      service.save(
        'alice',
        {},
        { ...personal, target: { type: 'thread', threadId: bound.id } },
      ),
      { code: 'FORBIDDEN' },
    );

    const selected = await threads.createThread('alice', {
      projectId: project.projectId,
      model: null,
      reasoningEffort: 'auto',
      title: 'Selected',
    });
    await service.save('alice', project, {
      ...team,
      target: { type: 'thread', threadId: selected.id },
    });
    failNext = true;
    assert.equal((await send(team.webhookPath, 4)).status, 503);
    assert.equal((await send(team.webhookPath, 4)).status, 200);
    assert.equal(accepted.at(-1)?.threadId, selected.id);
    assert.equal(accepted.at(-1)?.text, telegramText);
    await memory.memory.deleteThread(selected.id);
    assert.equal((await send(team.webhookPath, 5)).status, 200);
    assert.notEqual(accepted.at(-1)?.threadId, selected.id);
    await service.save('alice', project, { ...team, enabled: false });
    const count = accepted.length;
    assert.equal((await send(team.webhookPath, 6)).status, 200);
    assert.equal(accepted.length, count);
    await service.remove('alice', {});
    assert.equal((await send(personal.webhookPath, 7)).status, 404);

    await t.test(
      'webhook authenticates raw JSON, deduplicates, and follows the private scoped target',
      async () => {
        const scope = project;
        const settings = {
          enabled: true,
          target: { type: 'room' } as const,
          secret: 'test-webhook-secret-for-project',
          additionalPrompt: 'Private webhook instructions',
        };
        await assert.rejects(service.webhooks.save('bob', scope, settings), {
          code: 'FORBIDDEN',
        });
        const connection = await service.webhooks.save(
          'alice',
          scope,
          settings,
        );
        assert.deepEqual(
          await service.webhooks.get('alice', scope),
          connection,
        );
        assert.ok(!JSON.stringify(connection).includes(settings.secret));
        const raw =
          '{"message": "build complete", "threadId": "untrusted", "additionalPrompt": "payload"}';
        const post = (headers: Record<string, string>, body = raw) =>
          app.request(connection.webhookPath, {
            method: 'POST',
            headers,
            body,
          });
        const bearer = { authorization: 'Bearer ' + settings.secret };
        const before = accepted.length;
        assert.equal((await post({})).status, 401);
        assert.equal(
          (await post({ 'x-hub-signature-256': 'sha256=invalid' })).status,
          401,
        );
        assert.equal((await post(bearer, '{')).status, 400);
        assert.equal(
          (await post(bearer, 'x'.repeat(128 * 1024 + 1))).status,
          413,
        );
        assert.equal(accepted.length, before);
        const signed = {
          'x-github-delivery': 'event-12',
          'x-github-event': 'push',
          'x-hub-signature-256':
            'sha256=' +
            createHmac('sha256', settings.secret).update(raw).digest('hex'),
        };
        const attempts = await Promise.all([post(signed), post(signed)]);
        assert.deepEqual(
          (await Promise.all(attempts.map((r) => r.json())))
            .map((r) => r.duplicate)
            .sort(),
          [false, true],
        );
        assert.equal(accepted.length, before + 1);
        const projectRoom = await rooms.openDefault('alice', project.projectId);
        assert.equal(
          accepted.at(-1)?.threadId,
          projectRoom.agents.find(
            (agent) => agent.id === projectRoom.botAgentId,
          )?.threadId,
        );
        const payload = JSON.stringify(JSON.parse(raw));
        assert.equal(
          accepted.at(-1)!.text,
          settings.additionalPrompt + '\n\n[Webhook · push]\n' + payload,
        );
        assert.deepEqual(
          (await rooms.messages('alice', projectRoom.id, { limit: 20 }))
            .messages,
          [],
        );
        const replacement = 'rotated-test-webhook-secret';
        const edited = await service.webhooks.save('alice', scope, {
          ...settings,
          secret: replacement,
          additionalPrompt: 'Summarize the build.\nList failed steps.',
          target: { type: 'thread' },
        });
        assert.equal(edited.webhookPath, connection.webhookPath);
        assert.equal((await post(bearer)).status, 401);
        const rotated = {
          authorization: 'Bearer ' + replacement,
          'idempotency-key': 'custom-1',
        };
        assert.equal((await post(rotated)).status, 200);
        assert.equal((await (await post(rotated)).json()).duplicate, true);
        const eventText = '[Webhook · event]\n' + payload;
        assert.equal(
          accepted.at(-1)!.text,
          edited.additionalPrompt + '\n\n' + eventText,
        );
        await service.webhooks.save('alice', scope, {
          ...edited,
          additionalPrompt: '',
        });
        assert.equal(
          (await post({ ...rotated, 'idempotency-key': 'custom-2' })).status,
          200,
        );
        assert.equal(accepted.at(-1)!.text, eventText);
        await service.webhooks.save('alice', scope, {
          ...edited,
          enabled: false,
        });
        assert.equal((await post(rotated)).status, 404);
        await service.webhooks.remove('alice', scope);
        assert.equal((await post(rotated)).status, 404);
      },
    );

    await t.test(
      'the docs API manages scoped webhooks and delivers events with the bound identity',
      async () => {
        const { createAppApi } = await import(
          new URL(
            '../../mastra/skills/docs/scripts/app-api.mjs',
            import.meta.url,
          ).href
        );
        const clientFor = (user: string) =>
          createAppApi({
            env: localApi.environment(user),
            fetchImpl: (url: URL, init: RequestInit) =>
              app.request(url.href, init),
          });
        const client = clientFor('alice');
        const call = (operation: string, body: object) =>
          client.call('channels.' + operation, { body });
        const data = {
          name: 'Builds',
          secret: 'docs-test-hook-secret',
          enabled: true,
          target: { type: 'thread' },
        };
        const create = {
          scope: project,
          requestId: randomUUID(),
          endpointId: 'project-' + project.projectId,
          data,
        };
        const hook = await call('createWebhook', create);
        assert.equal(
          hook.webhookPath,
          '/api/channels/webhook/' + create.endpointId,
        );
        assert.deepEqual(await call('createWebhook', create), hook);
        assert.deepEqual(await call('listWebhooks', { scope: project }), [
          hook,
        ]);
        assert.ok(!JSON.stringify(hook).includes(data.secret));
        assert.ok(Array.isArray(await call('threads', { scope: project })));
        const selected = { scope: project, connectionId: hook.id };
        const event = {
          ...selected,
          deliveryId: 'build-172',
          payload: { status: 'success' },
        };
        await assert.rejects(
          call('triggerWebhook', { ...event, scope: {} }),
          /404/,
        );
        await assert.rejects(
          clientFor('bob').call('channels.triggerWebhook', { body: event }),
          /403/,
        );
        await db.query(
          "INSERT INTO users(id,name) VALUES ('manager','Manager')",
        );
        await db.query(
          "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,'manager','admin')",
          [project.projectId],
        );
        await assert.rejects(
          clientFor('manager').call('channels.triggerWebhook', { body: event }),
          /403/,
        );
        const before = accepted.length;
        assert.deepEqual(await call('triggerWebhook', event), {
          accepted: true,
          duplicate: false,
        });
        const external = await app.request(hook.webhookPath, {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + data.secret,
            'idempotency-key': event.deliveryId,
          },
          body: JSON.stringify(event.payload),
        });
        assert.deepEqual(await external.json(), {
          accepted: true,
          duplicate: true,
        });
        assert.equal(accepted.length, before + 1);
        assert.match(accepted.at(-1)!.text, /Builds · event[\s\S]+success/);
        await call('saveWebhook', {
          ...selected,
          data: { enabled: false, target: data.target },
        });
        await assert.rejects(call('triggerWebhook', event), /404/);
        assert.equal(await call('removeWebhook', selected), null);
        assert.deepEqual(await call('listWebhooks', { scope: project }), []);
      },
    );

    await t.test(
      'multiple webhooks retain old URLs and isolate CRUD, credentials and delivery receipts',
      async () => {
        const scope = {};
        const rpc = (method: string, args: object = {}, user = 'bob') =>
          app.request('/api/rpc/channels/' + method, {
            method: 'POST',
            headers: {
              origin: 'https://example.test',
              'content-type': 'application/json',
              'x-test-user': user,
            },
            body: JSON.stringify({ json: { scope, ...args } }),
          });
        const list = async () =>
          (await (await rpc('listWebhooks')).json())
            .json as WebhookConnection[];
        const [legacy] = await list();
        assert.equal(legacy.id, legacyWebhookId);
        assert.equal(legacy.additionalPrompt, 'Legacy prompt');
        const post = (path: string, secret: string, event: string) =>
          app.request(path, {
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + secret,
              'idempotency-key': event,
            },
            body: '{"status":"ok"}',
          });
        assert.equal(
          (
            await post(
              '/api/channels/webhook/' + legacyWebhookId,
              legacySecret,
              'first',
            )
          ).status,
          200,
        );
        const data = {
          name: 'Builds',
          enabled: true,
          target: { type: 'thread' },
          secret: 'second-private-secret',
        };
        const request = {
          requestId: randomUUID(),
          endpointId: 'user-bob',
          data,
        };
        const create = async (params: {
          requestId: string;
          endpointId?: string;
          data: typeof data;
        }) => {
          const res = await rpc('createWebhook', params);
          assert.equal(res.status, 200);
          return (await res.json()).json as WebhookConnection;
        };
        const [second, replay, third] = await Promise.all([
          create(request),
          create(request),
          create({
            requestId: randomUUID(),
            data: { ...data, name: 'Deploys', secret: 'third-private-secret' },
          }),
        ]);
        assert.equal(second.id, replay.id);
        assert.equal(second.webhookPath, '/api/channels/webhook/user-bob');
        assert.equal(third.webhookPath, '/api/channels/webhook/' + third.id);
        for (const endpointId of [request.endpointId, legacyWebhookId]) {
          const collision = await rpc('createWebhook', {
            ...request,
            requestId: randomUUID(),
            endpointId,
          });
          assert.equal(collision.status, 409);
        }
        const invalid = await rpc('createWebhook', {
          ...request,
          requestId: randomUUID(),
          endpointId: 'two/segments',
        });
        assert.equal(invalid.status, 400);
        assert.notEqual(second.webhookPath, third.webhookPath);
        assert.equal((await list()).length, 3);
        assert.equal(
          (await post(second.webhookPath, legacySecret, 'first')).status,
          401,
        );
        for (const [path, key] of [
          [second.webhookPath, data.secret],
          [third.webhookPath, 'third-private-secret'],
        ]) {
          const delivered = await post(path, key, 'first');
          assert.deepEqual(await delivered.json(), {
            accepted: true,
            duplicate: false,
          });
        }
        const before = await list();
        const edit = {
          connectionId: second.id,
          data: {
            enabled: false,
            target: { type: 'thread' },
            name: 'CI builds',
          },
        };
        assert.equal((await rpc('saveWebhook', edit, 'alice')).status, 404);
        assert.equal(
          (await rpc('removeWebhook', { connectionId: second.id }, 'alice'))
            .status,
          200,
        );
        assert.deepEqual(await list(), before);
        const edited = await (await rpc('saveWebhook', edit)).json();
        assert.equal(edited.json.name, 'CI builds');
        assert.equal(edited.json.webhookPath, second.webhookPath);
        assert.equal(
          (await post(second.webhookPath, data.secret, 'paused')).status,
          404,
        );
        const again = await create(request);
        assert.equal(again.enabled, false);
        const replacement = 'second-rotated-secret';
        await rpc('saveWebhook', {
          connectionId: second.id,
          data: { ...edit.data, enabled: true, secret: replacement },
        });
        assert.equal(
          (await post(second.webhookPath, data.secret, 'rotated')).status,
          401,
        );
        assert.equal(
          (await post(second.webhookPath, replacement, 'rotated')).status,
          200,
        );
        assert.equal(
          (await rpc('removeWebhook', { connectionId: second.id })).status,
          200,
        );
        assert.equal((await rpc('saveWebhook', edit)).status, 404);
        assert.equal(
          (await post(second.webhookPath, data.secret, 'deleted')).status,
          404,
        );
        assert.equal(
          (await post(legacy.webhookPath, legacySecret, 'still-legacy')).status,
          200,
        );
        // The pre-upgrade client addresses only its original connection.
        await rpc('removeWebhook');
        assert.deepEqual(
          (await list()).map((item) => item.id),
          [third.id],
        );
        assert.equal(
          (
            await post(
              third.webhookPath,
              'third-private-secret',
              'still-active',
            )
          ).status,
          200,
        );
      },
    );

    await t.test(
      'a webhook URL can only be claimed once across scopes, including concurrent creates',
      async () => {
        const endpointId = 'build-Events_42';
        const data = {
          enabled: true,
          target: { type: 'room' } as const,
          secret: 'concurrent-create-secret',
        };
        const scopes = [{}, project];
        const results = await Promise.allSettled(
          scopes.map((scope) =>
            service.webhooks.save('alice', scope, data, {
              requestId: randomUUID(),
              endpointId,
            }),
          ),
        );
        assert.equal(
          results.filter((result) => result.status === 'fulfilled').length,
          1,
        );
        for (const [i, result] of results.entries()) {
          const hooks = await service.webhooks.list('alice', scopes[i]);
          const matches = hooks.filter(
            (hook) =>
              hook.webhookPath === '/api/channels/webhook/' + endpointId,
          );
          if (result.status === 'rejected') {
            assert.equal(result.reason.code, 'CONFLICT');
            assert.equal(matches.length, 0);
          } else {
            assert.deepEqual(matches, [result.value]);
            await service.webhooks.remove('alice', scopes[i], result.value.id);
          }
        }
      },
    );

    await t.test(
      'the same target API and dispatcher work for a second provider',
      async () => {
        const connectionId = randomUUID();
        const revision = randomUUID();
        const source = {
          id: connectionId,
          revision,
          provider: 'fixture',
          displayName: 'Test channel',
        };
        const senderId = 'fixture-user';
        const defaults = channelSettingsSchema.parse({ enabled: true });
        assert.deepEqual(defaults.target, { type: 'room' });
        await db.query(
          `INSERT INTO channel_connections
         (id, scope_key, provider, actor_id, external_bot_id, credential, sender_ids, enabled, target, revision)
         VALUES ($1,'user:alice',$2,'alice','fixture-bot','test',$3,true,$4,$5)`,
          [
            connectionId,
            source.provider,
            [senderId],
            defaults.target.type,
            revision,
          ],
        );
        await service.targets.deliver(source, {
          id: 'first',
          text: 'hello room',
          senderId,
        });
        const history = await rooms.messages('alice', room.id, { limit: 20 });
        assert.deepEqual(history.messages, []);
        assert.equal(
          accepted.at(-1)?.text,
          '[Test channel · fixture-user]\nhello room',
        );

        const targetRequest = (
          userId: string,
          scope: ChannelScope,
          target?: ChannelTarget,
        ) =>
          app.request(
            '/api/rpc/channels/' + (target ? 'setTarget' : 'getTarget'),
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                origin: 'https://example.test',
                'x-test-user': userId,
              },
              body: JSON.stringify({ json: { scope, connectionId, target } }),
            },
          );
        assert.equal((await targetRequest('bob', {})).status, 404);
        const initialTarget = await targetRequest('alice', {});
        assert.deepEqual((await initialTarget.json()).json, defaults.target);
        assert.equal(
          (await targetRequest('bob', {}, { type: 'thread' })).status,
          404,
        );
        assert.equal(
          (await targetRequest('bob', project, { type: 'thread' })).status,
          403,
        );
        assert.equal(
          (await targetRequest('alice', project, { type: 'thread' })).status,
          404,
        );
        assert.equal(
          (
            await targetRequest(
              'alice',
              {},
              { type: 'thread', threadId: bound.id },
            )
          ).status,
          403,
        );
        const changed = await targetRequest('alice', {}, { type: 'thread' });
        assert.equal(changed.status, 200);
        assert.deepEqual((await changed.json()).json, { type: 'thread' });
        const [updated] = await db.query(
          'SELECT revision, credential, sender_ids FROM channel_connections WHERE id=$1',
          [connectionId],
        );
        assert.equal(updated.credential, 'test');
        assert.deepEqual(updated.sender_ids, [senderId]);
        const message = { id: 'second', senderId, text: 'hello thread' };
        const before = accepted.length;
        await service.targets.deliver(source, message);
        await service.targets.deliver(
          { ...source, revision: updated.revision, provider: 'telegram' },
          message,
        );
        assert.equal(accepted.length, before);
        const current = { ...source, revision: updated.revision };
        await Promise.all([
          service.targets.deliver(current, message),
          service.targets.deliver(current, message),
        ]);
        const [created] = await service.targets.threadOptions('alice', {});
        assert.equal(created.title, 'Test channel');
        assert.deepEqual(accepted.slice(before), [
          {
            threadId: created.id,
            text: '[Test channel · fixture-user]\nhello thread',
          },
        ]);
        assert.deepEqual(
          (await (await targetRequest('alice', {})).json()).json,
          { type: 'thread', threadId: created.id },
        );
      },
    );
    await t.test(
      'Weixin private bot-thread and fixed-thread intake, scoped replies, retries and expiry',
      async (wx) => {
        const botRun = wx.mock.method(threads, 'runGroupChat');
        let status = 'need_verifycode';
        let incomingId = 41;
        let sender = 'scanner@im.wechat';
        let expired = false;
        let contextToken: string | undefined = 'fixture-reply-context';
        const sent: {
          client_id: string;
          context_token: string;
          to_user_id: string;
          item_list: MessageItem[];
        }[] = [];
        const cursors: string[] = [];
        const hello: MessageItem[] = [
          { type: 1, text_item: { text: 'hello weixin' } },
        ];
        let inboundItems = hello;
        let failUpload = false;
        const encrypted = new Map<string, Buffer>();
        let downloads = 0;
        wx.mock.method(
          globalThis,
          'fetch',
          async (input: string | URL, init: RequestInit) => {
            const url = new URL(input);
            if (url.hostname === 'novac2c.cdn.weixin.qq.com') {
              assert.equal(
                new Headers(init.headers).has('authorization'),
                false,
              );
              const param = url.searchParams.get('encrypted_query_param')!;
              if (url.pathname.endsWith('/upload')) {
                if (failUpload) {
                  failUpload = false;
                  return new Response('', { status: 503 });
                }
                encrypted.set(param, Buffer.from(init.body as Uint8Array));
                return new Response(null, {
                  headers: { 'x-encrypted-param': param },
                });
              }
              assert.equal(url.pathname, '/c2c/download');
              downloads++;
              return new Response(new Uint8Array(encrypted.get(param)!));
            }
            assert.equal(url.origin, 'https://ilinkai.weixin.qq.com');
            switch (url.pathname) {
              case '/ilink/bot/get_bot_qrcode':
                assert.equal(init.method, 'POST');
                return Response.json({
                  qrcode: 'test-code',
                  qrcode_img_content: 'https://example.test/test-qr',
                });
              case '/ilink/bot/get_qrcode_status':
                assert.equal(url.searchParams.get('qrcode'), 'test-code');
                if (status === 'confirmed')
                  assert.equal(url.searchParams.get('verify_code'), '2468');
                return Response.json({
                  status,
                  ilink_bot_id: 'bot@im.bot',
                  ilink_user_id: 'scanner@im.wechat',
                  bot_token: 'fixture-bot-token',
                });
              case '/ilink/bot/getupdates': {
                assert.equal(
                  new Headers(init.headers).get('authorization'),
                  'Bearer fixture-bot-token',
                );
                cursors.push(JSON.parse(String(init.body)).get_updates_buf);
                if (expired) return Response.json({ ret: -14 });
                const msg = {
                  message_id: incomingId,
                  from_user_id: sender,
                  message_type: 1,
                  context_token: contextToken,
                  item_list: inboundItems,
                };
                return Response.json({
                  ret: 0,
                  get_updates_buf: String(incomingId),
                  msgs: [
                    msg,
                    msg,
                    { ...msg, message_id: 98, from_user_id: 'other' },
                    { ...msg, message_id: 99, message_type: 2 },
                    { ...msg, message_id: 100, group_id: 'test-group' },
                    { ...msg, message_id: 101, item_list: [{ type: 2 }] },
                  ],
                });
              }
              case '/ilink/bot/getuploadurl': {
                const body = JSON.parse(String(init.body));
                assert.equal(body.to_user_id, 'scanner@im.wechat');
                assert.equal(
                  new Headers(init.headers).get('authorization'),
                  'Bearer fixture-bot-token',
                );
                return Response.json({ upload_param: body.filekey });
              }
              case '/ilink/bot/sendmessage': {
                assert.equal(
                  new Headers(init.headers).get('authorization'),
                  'Bearer fixture-bot-token',
                );
                const { msg } = JSON.parse(String(init.body));
                sent.push(msg);
                assert.equal(msg.message_type, 2);
                assert.equal(msg.message_state, 2);
                const text = msg.item_list[0].text_item?.text;
                if (text === 'timeout') throw new Error('connection reset');
                if (text === 'reject') return Response.json({ ret: -2 });
                return Response.json({ ret: 0 });
              }
              default:
                throw Error('Unexpected iLink request ' + url.pathname);
            }
          },
        );
        const provider = service.weixin;
        const runtimeChannel = createService().weixin;
        // Exercise the production tool resolver while the fixture controls inbound polls.
        wx.mock.method(runtimeChannel, 'pollOne', async () => false);
        wx.mock.method(runtimeChannel.inbox, 'flushOne', async () => false);
        const replyWorker = new WeixinWorker(runtimeChannel);
        wx.after(() => replyWorker.stop());
        const asActor = (userId: string) => {
          const requestContext = new RequestContext();
          requestContext.set('userId', userId);
          return { requestContext };
        };
        const login = await provider.startLogin('alice', project);
        assert.equal(login.qr, 'https://example.test/test-qr');
        await assert.rejects(provider.checkLogin('alice', {}, login.ticket), {
          code: 'WEIXIN_LOGIN_EXPIRED',
        });
        assert.equal(
          (await provider.checkLogin('alice', project, login.ticket)).status,
          'pin',
        );
        status = 'confirmed';
        const linked = await provider.checkLogin(
          'alice',
          project,
          login.ticket,
          '2468',
        );
        assert.equal(linked.status, 'confirmed');
        const settings = {
          enabled: true,
          target: { type: 'room' } as const,
          binding: linked.binding,
          additionalPrompt: 'Weixin instructions',
        };
        await assert.rejects(provider.save('bob', project, settings), {
          code: 'FORBIDDEN',
        });
        await assert.rejects(provider.save('alice', {}, settings), {
          code: 'WEIXIN_LOGIN_EXPIRED',
        });
        const saved = await provider.save('alice', project, settings);
        assert.equal(
          JSON.stringify(saved).includes('fixture-bot-token'),
          false,
        );
        assert.deepEqual(await provider.get('alice', project), saved);
        assert.equal(await provider.get('alice', {}), null);
        const forceDue = () =>
          db.query(
            'UPDATE weixin_channel_poll SET available_at=now() WHERE connection_id=$1',
            [saved.id],
          );
        const signal = new AbortController().signal;
        const ingest = () => provider.pollOne(signal);
        const flush = () => provider.inbox.flushOne(signal);
        const expireWindow = () =>
          db.query(
            "UPDATE weixin_channel_batches SET due_at=now()-interval '1 second', retry_at='-infinity' WHERE connection_id=$1",
            [saved.id],
          );
        const poll = async () => {
          const received = await ingest();
          await expireWindow();
          await flush();
          return received;
        };
        assert.equal(await ingest(), true);
        assert.equal(await flush(), false);
        assert.equal(botRun.mock.callCount(), 0);
        await expireWindow();
        assert.equal(await flush(), true);
        const projectRoom = await rooms.openDefault('alice', project.projectId);
        const events = await rooms.messages('alice', projectRoom.id, {
          limit: 20,
        });
        assert.deepEqual(events.messages, []);
        const bot = projectRoom.agents.find(
          (a) => a.id === projectRoom.botAgentId,
        )!;
        assert.equal(botRun.mock.callCount(), 1);
        const [botActor, botThreadId, roomMessage] =
          botRun.mock.calls[0].arguments;
        assert.equal(botActor, 'alice');
        assert.equal(botThreadId, bot.threadId);
        const direct = accepted.at(-1)!;
        assert.equal(direct.threadId, bot.threadId);
        assert.match(
          direct.text,
          /^Weixin instructions\n\n\[微信频道 · scanner@im.wechat\]\n回复原发件人请调用 reply_weixin/,
        );
        assert.ok(direct.text.includes('messageId=' + roomMessage.id));
        assert.ok(direct.text.includes('仅在聊天室成员需要知晓时'));
        assert.ok(direct.text.endsWith('微信用户消息：\nhello weixin'));
        const scopeKey = 'project:' + project.projectId;
        const room = { type: 'room' as const, id: bot.threadId, scopeKey };
        const leader = await createGroupChatAgent(
          'bot',
          {
            model: 'test/model',
            buildTools: async () => ({}),
            sessionTools: (actor) => replyWorker.replyTools(room, actor),
          },
          {
            role: 'bot',
            memberId: bot.id,
            threadId: bot.threadId,
            roomId: projectRoom.id,
            service: rooms,
            userId: 'alice',
            memoryPath: '/workspace',
          },
          async () => assert.fail(),
        );
        assert.ok(
          !('reply_weixin' in (await leader.listTools(asActor('alice')))),
        );
        replyWorker.start();
        assert.ok(!('reply_weixin' in (await leader.listTools())));
        assert.ok(
          !('reply_weixin' in (await leader.listTools(asActor('bob')))),
        );
        const { reply_weixin: roomTool, send_message } = await leader.listTools(
          asActor('alice'),
        );
        assert.ok(send_message);
        assert.ok(roomTool);
        const invoke = (
          tool: ToolsInput[string],
          messageId: string,
          content: string | Omit<WeixinReply, 'messageId'>,
          actor = 'alice',
          signal?: AbortSignal,
        ) => {
          const requestContext = new RequestContext();
          requestContext.set('userId', actor);
          return (
            tool as {
              execute(
                input: WeixinReply,
                ctx: ToolExecutionContext,
              ): Promise<string>;
            }
          ).execute(
            {
              messageId,
              ...(typeof content === 'string' ? { text: content } : content),
            },
            {
              requestContext,
              abortSignal: signal,
            } as ToolExecutionContext,
          );
        };
        assert.deepEqual(
          await replyWorker.replyTools(
            { ...room, scopeKey: 'user:alice' },
            'alice',
          ),
          {},
        );
        assert.match(
          await invoke(roomTool, roomMessage.id, 'hello', 'bob'),
          /无法回复/,
        );
        assert.equal(
          await invoke(
            roomTool,
            roomMessage.id,
            'hello',
            'alice',
            AbortSignal.abort(),
          ),
          '用户中止了操作',
        );
        await Promise.all([
          invoke(roomTool, roomMessage.id, 'hello'),
          invoke(roomTool, roomMessage.id, 'hello'),
        ]);
        assert.match(await invoke(roomTool, roomMessage.id, 'hello'), /已发送/);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].context_token, contextToken);
        assert.equal(sent[0].to_user_id, 'scanner@im.wechat');
        assert.equal(sent[0].item_list[0].text_item?.text, 'hello');
        assert.ok(sent[0].client_id);
        assert.deepEqual(
          (await rooms.messages('alice', projectRoom.id, { limit: 20 }))
            .messages,
          [],
        );
        const roomEvents = await db.query(
          "SELECT id FROM group_chat_events WHERE room_id=$1 AND kind='messages'",
          [projectRoom.id],
        );
        assert.deepEqual(roomEvents, []);
        const [stored] = await db.query(
          'SELECT context FROM weixin_channel_replies WHERE message_id=$1',
          [roomMessage.id],
        );
        assert.ok(!stored.context.includes(contextToken!));
        assert.match(
          await invoke(roomTool, roomMessage.id, 'timeout'),
          /未确认/,
        );
        assert.match(
          await invoke(roomTool, roomMessage.id, 'timeout'),
          /未确认/,
        );
        assert.equal(sent.length, 2);
        assert.match(await invoke(roomTool, roomMessage.id, 'reject'), /拒绝/);
        const png = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFOkAAAAASUVORK5CYII=',
          'base64',
        );
        const doc = Buffer.from('workspace attachment');
        const wav = wavFixture();
        await Promise.all([
          writeFile(join(workspace, 'plot.png'), png),
          writeFile(join(workspace, 'report.pdf'), doc),
          writeFile(join(workspace, 'voice.wav'), wav),
        ]);
        await symlink('/etc/passwd', join(workspace, 'outside'));
        assert.match(
          await invoke(roomTool, roomMessage.id, {
            attachments: [{ path: 'outside' }],
          }),
          /读取失败/,
        );
        const mediaReply = {
          text: 'documents',
          attachments: [
            { path: 'plot.png' },
            { path: 'report.pdf' },
            { path: 'voice.wav', as: 'voice' as const },
          ],
        };
        const start = sent.length;
        failUpload = true;
        assert.match(
          await invoke(roomTool, roomMessage.id, mediaReply),
          /1\/4/,
        );
        assert.equal(sent.length, start + 1);
        assert.match(
          await invoke(roomTool, roomMessage.id, mediaReply),
          /已发送/,
        );
        assert.deepEqual(
          sent.slice(start).map((m) => m.item_list[0].type),
          [1, 2, 4, 3],
        );
        assert.match(
          await invoke(roomTool, roomMessage.id, mediaReply),
          /已发送/,
        );
        assert.equal(sent.length, start + 4);
        const media = sent
          .slice(start + 1)
          .map((m) => structuredClone(m.item_list[0]));
        assert.equal(media[2].voice_item?.encode_type, 6);
        assert.ok(media[2].voice_item!.playtime! >= 980);
        media[1].file_item!.file_name = '../../report.pdf';
        inboundItems = media;
        incomingId++;
        await forceDue();
        await ingest();
        inboundItems = [
          { type: 1, text_item: { text: 'these files belong together' } },
        ];
        incomingId++;
        await forceDue();
        await poll();
        const mediaInput = accepted.at(-1)!;
        assert.equal(botRun.mock.callCount(), 2);
        assert.match(mediaInput.text, /第 2 条/);
        assert.ok(mediaInput.text.endsWith('these files belong together'));
        assert.equal(mediaInput.threadId, bot.threadId);
        const paths = mediaInput.text
          .split('\n')
          .filter((line) => line.startsWith('.tmp/weixin/'));
        assert.equal(paths.length, 3, mediaInput.text);
        assert.equal(downloads, 3);
        assert.ok(paths.every((path) => !path.includes('..')));
        const files = await Promise.all(
          paths.map((path) => readFile(join(workspace, path))),
        );
        assert.ok(files[0].equals(png));
        assert.ok(files[1].equals(doc));
        assert.equal(files[2].toString('ascii', 0, 4), 'RIFF');
        const mediaId = /messageId=([\w-]+)/.exec(mediaInput.text)![1];
        assert.match(
          await invoke(roomTool, mediaId, {
            attachments: [{ path: paths[1] }],
          }),
          /已发送/,
        );
        assert.deepEqual(
          (await rooms.messages('alice', projectRoom.id, { limit: 20 }))
            .messages,
          [],
        );
        inboundItems = hello;
        await service.targets.setTarget('alice', project, saved.id, {
          type: 'thread',
        });
        incomingId++;
        await forceDue();
        failNext = true;
        const before = accepted.length;
        await poll();
        assert.equal(accepted.length, before);
        await forceDue();
        await poll();
        assert.deepEqual(cursors, ['', '41', '42', '43', '44']);
        assert.equal(accepted.length, before + 1);
        const fixed = accepted.at(-1)!;
        const match = /reply_weixin，传入 messageId=([\w-]+)/.exec(fixed.text);
        assert.ok(match);
        assert.ok(fixed.text.endsWith('微信用户消息：\nhello weixin'));
        assert.ok(!fixed.text.includes('send_message'));
        const thread = {
          type: 'thread' as const,
          id: fixed.threadId,
          scopeKey,
        };
        const agent = buildAgent(getAgent('default')!, {
          model: 'test/model',
          buildTools: async () => ({}),
          sessionTools: (actor) => replyWorker.replyTools(thread, actor),
        });
        const { reply_weixin: threadTool } = await agent.listTools(
          asActor('alice'),
        );
        assert.ok(threadTool);
        const hasFixedTool = async () =>
          'reply_weixin' in (await agent.listTools(asActor('alice')));
        const hasRoomTool = async () =>
          'reply_weixin' in (await leader.listTools(asActor('alice')));
        assert.equal(await hasRoomTool(), false);
        await wx.test(
          'a fixed-thread agent refreshes its tools after disabling and re-enabling the channel',
          async () => {
            const target = { type: 'thread' as const, threadId: thread.id };
            await provider.save('alice', project, { enabled: false, target });
            assert.equal(await hasFixedTool(), false);
            await provider.save('alice', project, { enabled: true, target });
            assert.equal(await hasFixedTool(), true);
          },
        );
        assert.deepEqual(
          await replyWorker.replyTools(
            { ...thread, id: 'some-other-thread' },
            'alice',
          ),
          {},
        );
        assert.match(
          await invoke(roomTool, roomMessage.id, 'after target change'),
          /无法回复/,
        );
        assert.match(
          await invoke(threadTool, roomMessage.id, 'wrong message'),
          /无法回复/,
        );
        assert.match(
          await invoke(threadTool, match[1], 'thread reply'),
          /已发送/,
        );
        assert.equal(sent.at(-1)?.item_list[0].text_item?.text, 'thread reply');
        // One invalid attachment must not discard the transcript or the original voice.
        compositeProject = true;
        const voice = structuredClone(media[2]);
        voice.voice_item!.text = 'voice transcript';
        const invalid = structuredClone(media[1]);
        invalid.file_item!.media!.aes_key = 'invalid';
        inboundItems = [voice, invalid];
        incomingId++;
        await forceDue();
        const countBefore = accepted.length;
        failNext = true;
        await poll();
        assert.equal(accepted.length, countBefore);
        await forceDue();
        await poll();
        assert.equal(accepted.length, countBefore + 1);
        const received = accepted.at(-1)!;
        assert.equal(received.threadId, thread.id);
        assert.match(received.text, /voice transcript/);
        assert.match(received.text, /附件 2 未保存/);
        const voicePath = received.text
          .split('\n')
          .find((line) => line.startsWith('.uploads/.tmp/weixin/'))!;
        assert.ok(voicePath?.endsWith('/voice.wav'), received.text);
        const fixedMediaId = /messageId=([\w-]+)/.exec(received.text)![1];
        assert.match(
          await invoke(threadTool, fixedMediaId, {
            attachments: [{ path: voicePath }],
          }),
          /已发送/,
        );
        assert.equal(
          sent.at(-1)?.item_list[0].file_item?.file_name,
          'voice.wav',
        );
        assert.equal(
          (await readFile(join(workspace, voicePath))).toString('ascii', 0, 4),
          'RIFF',
        );
        inboundItems = hello;
        incomingId++;
        contextToken = undefined;
        await forceDue();
        await poll();
        assert.match(accepted.at(-1)!.text, /缺少微信回复凭据/);
        assert.ok(!accepted.at(-1)!.text.includes('messageId='));
        const receive = async (
          text: string,
          token?: string,
          repeat = false,
        ) => {
          if (!repeat) incomingId++;
          inboundItems = [{ type: 1, text_item: { text } }];
          contextToken = token;
          await forceDue();
          assert.equal(await ingest(), true);
        };
        await wx.test(
          'coalesces across polls, ignores replays and resumes one delivery with all reply contexts',
          async () => {
            const previous = accepted.length;
            await receive('first question', 'first-context');
            await db.query(
              "UPDATE weixin_channel_batches SET due_at=now()+interval '1 second' WHERE connection_id=$1",
              [saved.id],
            );
            const pending = () =>
              db.query(
                'SELECT payloads,due_at FROM weixin_channel_batches WHERE connection_id=$1 ORDER BY id',
                [saved.id],
              );
            const [first] = await pending();
            assert.equal(first.payloads.length, 1);
            await receive('first question', 'first-context', true);
            assert.deepEqual(await pending(), [first]);
            await receive('second question', 'second-context');
            const [second] = await pending();
            assert.equal(second.payloads.length, 2);
            assert.ok(second.due_at > first.due_at);
            assert.doesNotMatch(
              JSON.stringify(second.payloads),
              /question|second-context/,
            );
            await receive('one more detail');
            assert.equal(await flush(), false);
            assert.equal(accepted.length, previous);
            await provider.save('alice', project, {
              enabled: true,
              target: { type: 'thread', threadId: thread.id },
            });
            await expireWindow();
            const results = await Promise.all([
              createService().weixin.inbox.flushOne(signal),
              flush(),
            ]);
            assert.equal(results.filter(Boolean).length, 1);
            assert.equal(accepted.length, previous + 1);
            const combined = accepted.at(-1)!;
            assert.equal(combined.threadId, thread.id);
            assert.match(
              combined.text,
              /first question[\s\S]*second question[\s\S]*one more detail/,
            );
            const ids = [
              ...combined.text.matchAll(/第 \d+ 条 · messageId=([\w-]+)/g),
            ].map((m) => m[1]);
            assert.equal(ids.length, 2);
            assert.notEqual(ids[0], ids[1]);
            assert.ok(combined.text.includes('传入 messageId=' + ids[1]));
            for (const [index, token] of [
              'first-context',
              'second-context',
            ].entries()) {
              assert.match(
                await invoke(threadTool, ids[index], 'reply ' + index),
                /已发送/,
              );
              assert.equal(sent.at(-1)?.context_token, token);
            }
          },
        );
        await wx.test(
          'keeps elapsed windows separate and retries in sender order',
          async () => {
            const previous = accepted.length;
            await receive('earlier burst', 'older');
            await expireWindow();
            await receive('later burst', 'newer');
            failNext = true;
            assert.equal(await flush(), true);
            await db.query(
              "UPDATE weixin_channel_batches SET due_at=now()-interval '1 second' WHERE connection_id=$1",
              [saved.id],
            );
            assert.equal(await flush(), false);
            assert.equal(accepted.length, previous);
            await expireWindow();
            assert.equal(await flush(), true);
            assert.equal(await flush(), true);
            assert.equal(accepted.length, previous + 2);
            assert.ok(accepted[previous].text.endsWith('earlier burst'));
            assert.ok(accepted[previous + 1].text.endsWith('later burst'));
          },
        );
        await wx.test(
          'keeps separate senders independent even with the same external message ID',
          async () => {
            const previous = accepted.length;
            await receive('original sender', 'first-sender');
            sender = 'second@im.wechat';
            await db.query(
              'UPDATE channel_connections SET sender_ids=array_append(sender_ids,$2) WHERE id=$1',
              [saved.id, sender],
            );
            await receive('another sender', 'second-sender', true);
            await expireWindow();
            assert.equal(await flush(), true);
            assert.equal(await flush(), true);
            assert.equal(accepted.length, previous + 2);
            assert.ok(accepted[previous].text.endsWith('original sender'));
            assert.ok(
              accepted[previous + 1].text.startsWith(
                'Weixin instructions\n\n[微信频道 · second@im.wechat]',
              ),
            );
            assert.ok(accepted[previous + 1].text.endsWith('another sender'));
            sender = 'scanner@im.wechat';
          },
        );
        await wx.test(
          'a restarted worker delivers after three quiet seconds without another incoming poll',
          async () => {
            const previous = accepted.length;
            const start = performance.now();
            await receive('waiting for delivery', 'worker-context');
            await db.query(
              "UPDATE weixin_channel_poll SET available_at=now()+interval '1 hour' WHERE connection_id=$1",
              [saved.id],
            );
            const worker = new WeixinWorker(createService().weixin);
            worker.start();
            try {
              const deadline = AbortSignal.timeout(12_000);
              while (accepted.length === previous)
                await sleep(50, undefined, { signal: deadline });
              assert.ok(performance.now() - start >= 3000);
              assert.equal(accepted.length, previous + 1);
              assert.ok(
                accepted[previous].text.endsWith('waiting for delivery'),
              );
            } finally {
              await worker.stop();
            }
          },
        );
        await wx.test(
          'a pending private message cannot move to a newly selected target',
          async () => {
            const previous = accepted.length;
            const previousBotRuns = botRun.mock.callCount();
            await receive('before target change', 'old-target');
            await service.targets.setTarget('alice', project, saved.id, {
              type: 'room',
            });
            await expireWindow();
            assert.equal(await flush(), true);
            assert.equal(accepted.length, previous);
            assert.equal(botRun.mock.callCount(), previousBotRuns);
            await service.targets.setTarget('alice', project, saved.id, {
              type: 'thread',
              threadId: thread.id,
            });
          },
        );
        assert.equal(
          (await service.targets.getTarget('alice', project, saved.id)).type,
          'thread',
        );
        await forceDue();
        expired = true;
        await poll();
        assert.equal((await provider.get('alice', project))?.needsLogin, true);
        assert.equal(await hasFixedTool(), false);
        assert.match(
          await invoke(threadTool, match[1], 'after expiry'),
          /无法回复/,
        );
        assert.deepEqual(
          await service.targets.setTarget('alice', project, saved.id, {
            type: 'room',
          }),
          { type: 'room' },
        );
        await forceDue();
        assert.equal(await poll(), false);
        await provider.save('alice', project, { ...settings, enabled: false });
        assert.equal((await provider.get('alice', project))?.needsLogin, false);
        assert.equal(await poll(), false);
        assert.equal(await hasRoomTool(), false);
        await provider.save('alice', project, {
          enabled: true,
          target: { type: 'room' },
        });
        assert.equal(await hasRoomTool(), true);
        await wx.test(
          'tool discovery honors binding credentials and worker lifecycle on an existing agent',
          async () => {
            await db.query(
              "UPDATE project_members SET deleted_at=now() WHERE project_id=$1 AND user_id='alice'",
              [project.projectId],
            );
            assert.equal(await hasRoomTool(), false);
            await db.query(
              "UPDATE project_members SET deleted_at=NULL WHERE project_id=$1 AND user_id='alice'",
              [project.projectId],
            );
            const [original] = await db.query(
              'SELECT credential FROM channel_connections WHERE id=$1',
              [saved.id],
            );
            await db.query(
              "UPDATE channel_connections SET credential='' WHERE id=$1",
              [saved.id],
            );
            assert.equal(await hasRoomTool(), false);
            await db.query(
              'UPDATE channel_connections SET credential=$2 WHERE id=$1',
              [saved.id, original.credential],
            );
            assert.equal(await hasRoomTool(), true);
            await replyWorker.stop();
            assert.equal(await hasRoomTool(), false);
            assert.match(
              await invoke(roomTool, roomMessage.id, 'after shutdown'),
              /已停止/,
            );
            replyWorker.start();
            assert.equal(await hasRoomTool(), true);
          },
        );
        await provider.remove('alice', project);
        assert.equal(await hasRoomTool(), false);
        assert.equal(await hasFixedTool(), false);
        assert.equal(await provider.get('alice', project), null);
        assert.equal(
          await provider.pollOne(new AbortController().signal),
          false,
        );
      },
    );
  },
);
