import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { defaultVideoGenConfig, type VideoGenConfig } from '@aime/shared/tools';
import { withAbortSignal } from '../../lib/abort.js';
import { BuiltinTool } from '../../modules/tools/base.js';
import type { ToolDependencies } from '../../modules/tools/types.js';
import {
  VideoInputError,
  videoFormats,
  videoMediaTypes,
  videoRatios,
  videoResolutions,
  videoTaskTypes,
  type VideoMedia,
} from '../providers/video-model.js';

const inputSchema = z.object({
  prompt: z
    .string()
    .optional()
    .describe(
      'Describe the video or changes. Use Image 1, Video 1 and Audio 1 to refer to the ordered references.',
    ),
  media: z
    .array(
      z.object({
        type: z.enum(videoMediaTypes),
        url: z
          .string()
          .describe('A conversation workspace path or public HTTP(S) URL.'),
      }),
    )
    .optional()
    .describe(
      'Use first/last frames OR ordered reference images, videos and audio.',
    ),
  reference_task_type: z
    .enum(videoTaskTypes)
    .optional()
    .describe(
      'Use auto for text or frames. Editing and extension require reference video and adaptive ratio.',
    ),
  duration: z
    .number()
    .optional()
    .describe(
      '2–45 whole seconds or -1 for automatic duration. Editing requires -1.',
    ),
  resolution: z.enum(videoResolutions).optional(),
  ratio: z.enum(videoRatios).optional(),
  audio: z
    .boolean()
    .optional()
    .describe('Include audio in the video (default true).'),
  output_format: z.enum(videoFormats).optional(),
  watermark: z.boolean().optional(),
});

export function createVideoGenTool(
  config: VideoGenConfig = defaultVideoGenConfig,
  dependencies: Pick<ToolDependencies, 'videoModel' | 'recordAsset'> = {},
) {
  return createTool({
    id: 'video_gen',
    description:
      'Generate, edit or extend one video and save it in the conversation workspace. Provide a prompt or media. This is a paid operation which may take several minutes. Submit once and wait for the result.',
    inputSchema,
    outputSchema: z.object({
      ok: z.boolean(),
      isError: z.boolean().optional(),
      file_path: z.string().optional(),
      duration: z.number().optional(),
      content: z.array(
        z.union([
          z.object({ type: z.literal('text'), text: z.string() }),
          z.object({
            type: z.literal('file'),
            mimeType: z.string(),
            url: z.string(),
            filename: z.string(),
          }),
        ]),
      ),
    }),
    execute: async (input, context) => {
      const timeout = AbortSignal.timeout(config.timeoutMs);
      const signal = context?.abortSignal
        ? AbortSignal.any([context.abortSignal, timeout])
        : timeout;
      let failure =
        'Select an enabled video model in tool settings or set a default video model. Check the provider credentials, workspace and region.';
      try {
        return await withAbortSignal(signal, async () => {
          if (!input.prompt?.trim() && !input.media?.length)
            throw new VideoInputError('Provide a prompt or media.');
          const fs = context?.workspace?.filesystem;
          if (!fs)
            throw new VideoInputError(
              'Video generation needs a workspace to save the result.',
            );
          if (!dependencies.videoModel) throw new Error();
          const { reference, model } = await dependencies.videoModel(
            config.model,
          );
          signal.throwIfAborted();
          const media: VideoMedia[] = [];
          failure = 'Could not read the referenced workspace media.';
          for (const { type, url } of input.media ?? []) {
            signal.throwIfAborted();
            if (!url.trim())
              throw new VideoInputError('A media URL or path is required.');
            if (URL.canParse(url)) {
              media.push({ type, url });
            } else {
              const stat = await fs.stat(url);
              if (stat.type !== 'file')
                throw new VideoInputError('Expected a workspace file.');
              media.push({
                type,
                fileName: basename(url),
                size: stat.size,
                read: async () => Buffer.from(await fs.readFile(url)),
              });
            }
          }
          signal.throwIfAborted();
          failure =
            'Video submission failed. Check model activation, provider settings and media. Verify task status before retrying.';
          let task = await model.doGenerate({
            prompt: input.prompt,
            media,
            referenceTaskType: input.reference_task_type,
            resolution: input.resolution,
            ratio: input.ratio,
            duration: input.duration,
            audio: input.audio,
            outputFormat: input.output_format,
            watermark: input.watermark,
            abortSignal: signal,
          });
          failure =
            'Could not retrieve the video task. Check the provider console before retrying.';
          while (task.status === 'queued' || task.status === 'running') {
            await delay(model.pollingIntervalMs, undefined, { signal });
            task = await model.getTask(task.taskId, { abortSignal: signal });
          }
          if (task.status !== 'succeeded') {
            failure =
              task.status === 'unknown'
                ? 'Video task is unknown or expired.'
                : task.status === 'cancelled'
                  ? 'Video task was cancelled.'
                  : 'Video generation failed. Check the provider console.';
            throw new Error();
          }
          signal.throwIfAborted();
          failure =
            'Video generated but could not be saved. Retrieve it from the provider console before the link expires. Do not regenerate.';
          const data = await model.downloadVideo(task.videoUrl, signal);
          signal.throwIfAborted();
          const mimeType =
            task.format === 'mov' ? 'video/quicktime' : 'video/mp4';
          const filename = `${randomUUID()}.${task.format}`;
          const path = `outputs/videos/${filename}`;
          await fs.mkdir('outputs/videos', { recursive: true });
          signal.throwIfAborted();
          await fs.writeFile(path, data, { overwrite: false });
          signal.throwIfAborted();
          const actor = context?.requestContext?.get('userId');
          const { threadId, resourceId, toolCallId } = context?.agent ?? {};
          if (threadId && resourceId) {
            failure = `Video saved to "${path}" but asset registration failed. Do not regenerate.`;
            await dependencies.recordAsset?.({
              threadId,
              resourceId,
              createdBy:
                typeof actor === 'string' && actor.trim()
                  ? actor
                  : resourceId.startsWith('user:')
                    ? resourceId.slice(5) || null
                    : null,
              path,
              mimeType,
              size: data.byteLength,
              model: reference,
              toolName: 'video_gen',
              toolCallId,
              metadata:
                task.duration !== undefined ? { duration: task.duration } : {},
            });
          }
          return {
            ok: true,
            file_path: path,
            duration: task.duration,
            content: [
              { type: 'text' as const, text: `Video saved to "${path}".` },
              ...(threadId
                ? [
                    {
                      type: 'file' as const,
                      mimeType,
                      filename,
                      url: `/api/threads/${encodeURIComponent(threadId)}/files/raw?${new URLSearchParams({ path })}`,
                    },
                  ]
                : []),
            ],
          };
        });
      } catch (error) {
        const text = context?.abortSignal?.aborted
          ? '用户中止了操作'
          : timeout.aborted
            ? 'Video generation timed out. The provider task may still be running. Check its status before retrying.'
            : error instanceof VideoInputError
              ? error.message
              : failure;
        return {
          ok: false,
          isError: true,
          content: [{ type: 'text' as const, text }],
        };
      }
    },
    toModelOutput: (output) => ({
      type: 'text',
      value: output.content.find((part) => part.type === 'text')?.text ?? '',
    }),
  });
}

export class VideoGenTool extends BuiltinTool<'video_gen'> {
  override readonly forceRender = true;
  constructor() {
    super(createVideoGenTool(), 'video_gen');
  }
  protected override create(
    config: VideoGenConfig,
    dependencies: ToolDependencies,
  ) {
    return createVideoGenTool(config, dependencies);
  }
}
