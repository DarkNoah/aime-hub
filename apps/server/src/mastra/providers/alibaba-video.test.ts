import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isValidationError, noopObserve } from '@mastra/core/tools';
import { LocalFilesystem, Workspace } from '@mastra/core/workspace';
import { defaultVideoGenConfig } from '@aime/shared/tools';
import { readFileBlocks } from '../../../../web/src/components/chat/message-preview/read-file-output.js';
import { summarizeTurn } from '../../modules/threads/turns.js';
import { buildTools } from '../../modules/tools/registry.js';
import { createVideoGenTool } from '../tools/video_gen.js';
import { AlibabaProvider } from './alibaba.js';
import type { requestWebResource } from '../web/request.js';

const agent = {
  agentId: 'agent',
  toolCallId: 'video-call',
  suspend: async () => {},
  messages: [],
  threadId: 'thread',
  resourceId: 'user:owner',
};
const provider = {
  id: 'cloud',
  type: 'alibaba-cn',
  baseUrl: 'https://chat.example.test/v1',
  apiKey: 'synthetic-api-key',
  metadata: { workspaceId: 'workspace' },
};
const reference = 'cloud/happywan';
const videoUrl = 'https://result.example.test/out.mp4?signature=secret';
const resultData = Buffer.from('\x00\x00\x00\x18ftypisom0000');
const json = (value: unknown) => ({
  url: 'https://example.test',
  status: 200,
  headers: {},
  body: Buffer.from(JSON.stringify(value)),
});

async function fixture(t: TestContext, request: typeof requestWebResource) {
  const directory = await mkdtemp(join(tmpdir(), 'video-gen-'));
  const workspace = new Workspace({
    filesystem: new LocalFilesystem({ basePath: directory }),
  });
  t.after(async () => {
    await workspace.destroy();
    await rm(directory, { recursive: true, force: true });
  });
  await workspace.init();
  const model = new AlibabaProvider(provider, undefined, request).videoModel(
    'happywan',
  );
  const assets: unknown[] = [];
  const tool = createVideoGenTool(
    { ...defaultVideoGenConfig, enabled: true },
    {
      videoModel: async () => ({ reference, model }),
      recordAsset: async (asset) => {
        assets.push(asset);
      },
    },
  );
  return {
    directory,
    workspace,
    model,
    assets,
    tool,
    context: { workspace, agent, observe: noopObserve },
  };
}

test('video_gen is opt-in and uses workspace OSS uploads, polling, private downloads and video attachments', async (t) => {
  assert.deepEqual(await buildTools(['video_gen']), {});
  assert.ok(
    (await buildTools(['video_gen'], { video_gen: { enabled: true } }))
      .video_gen,
  );
  let submissions = 0,
    polls = 0;
  const f = await fixture(t, async (url, init) => {
    if (url === 'https://upload.example.test/') {
      assert.equal(init.headers?.authorization, undefined);
      assert.match(String(init.body), /frame.png/);
      return json({});
    }
    if (url === videoUrl) {
      assert.equal(init.headers?.authorization, undefined);
      return { ...json({}), body: resultData };
    }
    assert.equal(init.headers?.authorization, 'Bearer synthetic-api-key');
    if (url.endsWith('/uploads?action=getPolicy&model=happywan'))
      return json({
        data: {
          upload_host: 'https://upload.example.test',
          upload_dir: 'temporary',
          oss_access_key_id: 'oss-id',
          signature: 'signature',
          policy: 'policy',
          x_oss_object_acl: 'private',
          x_oss_forbid_overwrite: 'true',
          max_file_size_mb: 30,
        },
      });
    if (init.method === 'POST') {
      submissions++;
      assert.match(url, /video-synthesis$/);
      assert.equal(init.headers?.['X-DashScope-OssResourceResolve'], 'enable');
      const { input } = JSON.parse(String(init.body));
      assert.equal(input.media[0].type, 'first_frame');
      assert.match(input.media[0].url, /^oss:\/\/temporary\/.+-frame.png$/);
      return json({ output: { task_id: 'id', task_status: 'PENDING' } });
    }
    polls++;
    assert.match(url, /\/tasks\/id$/);
    if (polls === 1)
      return json({ output: { task_id: 'id', task_status: 'RUNNING' } });
    return json({
      output: { task_id: 'id', task_status: 'SUCCEEDED', video_url: videoUrl },
      usage: { output_video_duration: 4 },
    });
  });
  Object.defineProperty(f.model, 'pollingIntervalMs', { value: 1 });
  await f.workspace.filesystem!.writeFile('frame.png', Buffer.from('fixture'));
  const output = await f.tool.execute!(
    {
      prompt: 'night city',
      media: [{ type: 'first_frame', url: 'frame.png' }],
    },
    f.context,
  );
  assert.ok(
    output && !isValidationError(output) && output.ok && output.file_path,
    JSON.stringify(output),
  );
  assert.equal(submissions, 1);
  assert.equal(polls, 2);
  assert.match(output.file_path, /^outputs\/videos\/.+\.mp4$/);
  assert.deepEqual(
    await readFile(join(f.directory, output.file_path)),
    resultData,
  );
  assert.doesNotMatch(
    JSON.stringify(output),
    /secret|synthetic-api-key|oss:|base64/,
  );
  assert.deepEqual(f.assets, [
    {
      threadId: 'thread',
      resourceId: 'user:owner',
      createdBy: 'owner',
      path: output.file_path,
      size: resultData.length,
      mimeType: 'video/mp4',
      toolName: 'video_gen',
      toolCallId: 'video-call',
      metadata: { duration: 4 },
      model: reference,
    },
  ]);
  const summary = summarizeTurn(
    {
      id: 'turn',
      messages: [
        {
          id: 'message',
          role: 'assistant',
          parts: [
            {
              type: 'tool-video_gen',
              toolCallId: 'video-call',
              state: 'output-available',
              input: { media: [{ url: 'private-input' }] },
              output,
            },
          ],
        },
      ],
    },
    undefined,
    { threadId: 'thread' },
  );
  assert.equal(summary.assetRevision, 'video-call');
  assert.ok(!JSON.stringify(summary).includes('private-input'));
  const part = summary.assistant!.parts[0];
  assert.ok(part.type === 'tool-video_gen');
  const [media] = readFileBlocks(part.output);
  assert.ok(media.type === 'media');
  assert.equal(media.mediaType, 'video/mp4');
  assert.equal(
    media.source,
    `/api/threads/thread/files/raw?path=${encodeURIComponent(output.file_path)}`,
  );
});

test('video_gen stops polling on abort, never resubmits or records failed tasks and redacts errors', async (t) => {
  const controller = new AbortController();
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    if (calls === 1) {
      setTimeout(() => controller.abort(), 5);
      return json({ output: { task_id: 'slow', task_status: 'PENDING' } });
    }
    return json({
      output: {
        task_id: 'failed',
        task_status: 'FAILED',
        message: provider.apiKey,
      },
    });
  });
  const result = await f.tool.execute!(
    { prompt: 'city' },
    { ...f.context, abortSignal: controller.signal },
  );
  assert.match(JSON.stringify(result), /用户中止了操作/);
  assert.equal(calls, 1);
  const failed = await f.tool.execute!({ prompt: 'city' }, f.context);
  assert.ok(failed && !isValidationError(failed) && failed.isError);
  assert.doesNotMatch(JSON.stringify(failed), /synthetic-api-key/);
  assert.equal(calls, 2);
  assert.deepEqual(f.assets, []);
});
