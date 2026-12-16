import { extname } from 'node:path';
import { z } from 'zod';
import { requestWebResource, webUrl } from '../../web/request.js';
import { fileContentFormat } from '../../../modules/files/content/formats.js';
import {
  VideoInputError,
  videoFormats,
  videoRatios,
  videoResolutions,
  videoTaskTypes,
  type VideoGenerationOptions,
  type VideoMedia,
  type VideoModel,
  type VideoTask,
} from '../video-model.js';
import { ALIBABA_VIDEO_MODELS } from './catalog.js';
import { AlibabaClient } from './client.js';
import { uploadToAlibabaOss } from './upload.js';

const limits = {
  first_frame: 1,
  last_frame: 1,
  reference_image: 50,
  reference_video: 10,
  reference_audio: 10,
};

const formats = {
  image: ['jpeg', 'jpg', 'png', 'bmp', 'webp', 'heic', 'heif', 'tiff', 'gif'],
  video: ['mp4', 'quicktime'],
  audio: ['mpeg', 'mp3', 'wav'],
};
const maxMb = { image: 30, video: 200, audio: 15 };

function validateMedia(item: VideoMedia) {
  const kind =
    item.type === 'reference_video'
      ? 'video'
      : item.type === 'reference_audio'
        ? 'audio'
        : 'image';
  const maxBytes = maxMb[kind] * 1024 * 1024;
  const allowed = formats[kind].map((format) => `${kind}/${format}`);
  if ('url' in item) {
    const { url } = item;
    if (url.startsWith('data:')) {
      const header = /^data:([^;,]+);base64,/.exec(url);
      if (kind === 'video' || !header || !allowed.includes(header[1]))
        throw new VideoInputError(
          'Use an image or audio data URL, or a public URL for video.',
        );
      const data = url.slice(header[0].length);
      if (
        !data ||
        data.length > Math.ceil(maxBytes / 3) * 4 ||
        !/^[a-zA-Z0-9+/]+={0,2}$/.test(data) ||
        data.length % 4 === 1 ||
        Buffer.byteLength(data, 'base64') > maxBytes
      )
        throw new VideoInputError('Invalid or oversized media data URL.');
    } else {
      const parsed = URL.canParse(url) ? new URL(url) : undefined;
      if (
        !parsed?.hostname ||
        parsed.username ||
        parsed.password ||
        !['https:', 'http:', 'oss:'].includes(parsed.protocol)
      )
        throw new VideoInputError(
          'Use a public HTTP(S) URL or temporary oss:// reference.',
        );
    }
    return { type: item.type, url };
  }

  const extension = extname(item.fileName).slice(1).toLowerCase();
  const mimeType = ['heic', 'heif'].includes(extension)
    ? `image/${extension}`
    : fileContentFormat(item.fileName)?.mimeType;
  if (
    !mimeType ||
    !allowed.includes(mimeType) ||
    !item.size ||
    item.size > maxBytes
  )
    throw new VideoInputError(
      `Invalid ${kind} file. Use a supported format up to ${maxMb[kind]} MB.`,
    );
  return { ...item, mimeType, maxBytes };
}

function validateInput(options: VideoGenerationOptions) {
  const {
    prompt,
    media = [],
    referenceTaskType = 'auto',
    resolution = '1080P',
    ratio = 'adaptive',
    duration = -1,
    outputFormat = 'mp4',
  } = options;
  if (!prompt?.trim() && !media.length)
    throw new VideoInputError('Provide a prompt or media.');
  if (prompt && Array.from(prompt).length > 25000)
    throw new VideoInputError('Use a prompt of at most 25000 characters.');
  if (
    !videoTaskTypes.includes(referenceTaskType) ||
    !videoRatios.includes(ratio) ||
    !videoResolutions.includes(resolution) ||
    !videoFormats.includes(outputFormat)
  )
    throw new VideoInputError(
      'Unsupported video task, aspect ratio, resolution or output format.',
    );
  if (
    duration !== -1 &&
    (!Number.isInteger(duration) || duration < 2 || duration > 45)
  )
    throw new VideoInputError(
      'Use an integer duration of 2–45 seconds or -1 for automatic duration.',
    );
  const counts = new Map<VideoMedia['type'], number>();
  for (const { type } of media) {
    const count = (counts.get(type) ?? 0) + 1;
    if (!Object.hasOwn(limits, type) || count > limits[type])
      throw new VideoInputError(
        'Use at most one first and last frame, 50 reference images, 10 videos and 10 audio files.',
      );
    counts.set(type, count);
  }
  const frames =
    (counts.get('first_frame') ?? 0) + (counts.get('last_frame') ?? 0);
  if (frames && frames !== media.length)
    throw new VideoInputError(
      'First and last frames cannot be mixed with reference media.',
    );
  if ((!media.length || frames) && referenceTaskType !== 'auto')
    throw new VideoInputError('Use auto for text or frame generation.');
  if (
    referenceTaskType === 'edit' &&
    (!counts.has('reference_video') || ratio !== 'adaptive' || duration !== -1)
  )
    throw new VideoInputError(
      'Editing needs a reference video, adaptive ratio and automatic duration.',
    );
  if (
    referenceTaskType === 'extend' &&
    (counts.get('reference_video') !== media.length || ratio !== 'adaptive')
  )
    throw new VideoInputError(
      'Extension needs only reference videos and adaptive ratio.',
    );
  return media.map(validateMedia);
}

const taskSchema = z.object({
  output: z.object({
    task_id: z.string().trim().min(1),
    task_status: z.enum([
      'PENDING',
      'RUNNING',
      'SUCCEEDED',
      'FAILED',
      'CANCELED',
      'UNKNOWN',
    ]),
    video_url: z.string().optional(),
    last_frame_url: z.string().optional(),
    output_format: z.enum(videoFormats).optional(),
  }),
  usage: z.object({ output_video_duration: z.number().optional() }).optional(),
});

function parseTask(data: unknown, expectedId?: string): VideoTask {
  const { output, usage } = taskSchema.parse(data);
  const taskId = output.task_id;
  if (expectedId && taskId !== expectedId)
    throw new Error('HappyWan returned a different task ID');
  switch (output.task_status) {
    case 'PENDING':
      return { taskId, status: 'queued' };
    case 'RUNNING':
      return { taskId, status: 'running' };
    case 'FAILED':
      return { taskId, status: 'failed', error: 'HappyWan generation failed' };
    case 'CANCELED':
      return {
        taskId,
        status: 'cancelled',
        error: 'HappyWan generation cancelled',
      };
    case 'UNKNOWN':
      return {
        taskId,
        status: 'unknown',
        error: 'Unknown or expired HappyWan task',
      };
    case 'SUCCEEDED': {
      if (!output.video_url)
        throw new Error('HappyWan succeeded without a video URL');
      webUrl(output.video_url);
      if (output.last_frame_url) webUrl(output.last_frame_url);
      return {
        taskId,
        status: 'succeeded',
        videoUrl: output.video_url,
        format: output.output_format ?? 'mp4',
        ...(output.last_frame_url
          ? { lastFrameUrl: output.last_frame_url }
          : {}),
        ...(usage?.output_video_duration !== undefined
          ? { duration: usage.output_video_duration }
          : {}),
      };
    }
  }
}

export class AlibabaVideoModel implements VideoModel {
  readonly provider = 'alibaba';
  readonly modelId: string;
  readonly pollingIntervalMs = 15000;
  private readonly apiBase: string;
  private readonly client: AlibabaClient;

  constructor(options: {
    modelId: string;
    region: string;
    apiBase: string;
    apiKey: string;
    request?: typeof requestWebResource;
  }) {
    if (
      !ALIBABA_VIDEO_MODELS.some(
        ({ id, regions }) =>
          id === options.modelId && regions.includes(options.region),
      )
    )
      throw new Error(
        `Alibaba video model ${options.modelId} is not supported in ${options.region}`,
      );
    this.modelId = options.modelId;
    this.apiBase = options.apiBase.replace(/\/+$/, '');
    this.client = new AlibabaClient(options.apiKey, options.request);
  }

  async doGenerate(options: VideoGenerationOptions): Promise<VideoTask> {
    const signal = options.abortSignal ?? AbortSignal.timeout(300_000);
    signal.throwIfAborted();
    const media: { type: VideoMedia['type']; url: string }[] = [];
    for (const item of validateInput(options)) {
      signal.throwIfAborted();
      if (item.url !== undefined) {
        media.push(item);
        continue;
      }
      const data = await item.read();
      signal.throwIfAborted();
      if (data.byteLength !== item.size || data.byteLength > item.maxBytes)
        throw new VideoInputError('Media file size changed while reading.');
      const response = await this.client.json(
        `${this.apiBase}/uploads?action=getPolicy&model=${encodeURIComponent(this.modelId)}`,
        { signal },
      );
      const url = await uploadToAlibabaOss(
        z.object({ data: z.unknown() }).parse(response).data,
        {
          data,
          fileName: item.fileName,
          mimeType: item.mimeType,
          abortSignal: signal,
        },
        this.client.request,
      );
      media.push({ type: item.type, url });
    }
    const data = await this.client.json(
      `${this.apiBase}/services/aigc/video-generation/video-synthesis`,
      {
        signal,
        headers: {
          'X-DashScope-Async': 'enable',
          ...(media.some(({ url }) => /^oss:\/\//i.test(url))
            ? { 'X-DashScope-OssResourceResolve': 'enable' }
            : {}),
        },
        body: {
          model: this.modelId,
          input: {
            ...(options.prompt?.trim() ? { prompt: options.prompt } : {}),
            ...(media.length ? { media } : {}),
          },
          parameters: {
            reference_task_type: options.referenceTaskType ?? 'auto',
            resolution: options.resolution,
            ratio: options.ratio ?? 'adaptive',
            duration: options.duration ?? -1,
            audio: options.audio,
            output_format: options.outputFormat,
            return_last_frame: options.returnLastFrame,
            watermark: options.watermark,
          },
        },
      },
    );
    return parseTask(data);
  }

  async getTask(taskId: string, options?: { abortSignal?: AbortSignal }) {
    if (!taskId.trim() || taskId === '.' || taskId === '..')
      throw new Error('Invalid HappyWan task ID');
    const data = await this.client.json(
      `${this.apiBase}/tasks/${encodeURIComponent(taskId)}`,
      { signal: options?.abortSignal ?? AbortSignal.timeout(120_000) },
    );
    return parseTask(data, taskId);
  }

  async downloadVideo(url: string, signal: AbortSignal) {
    return this.client.download(url, signal, 256 * 1024 * 1024);
  }
}
