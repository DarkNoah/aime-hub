export const videoMediaTypes = [
  'first_frame',
  'last_frame',
  'reference_image',
  'reference_video',
  'reference_audio',
] as const;
export const videoTaskTypes = ['auto', 'reference', 'edit', 'extend'] as const;
export const videoResolutions = ['480P', '720P', '1080P'] as const;
export const videoRatios = [
  'adaptive',
  '21:9',
  '16:9',
  '4:3',
  '1:1',
  '3:4',
  '9:16',
] as const;
export const videoFormats = ['mp4', 'mov'] as const;

export type VideoMedia = { type: (typeof videoMediaTypes)[number] } & (
  | { url: string }
  // Read files one at a time so multi-reference requests don't buffer all inputs.
  | { fileName: string; size: number; read: () => Promise<Uint8Array> }
);

export interface VideoGenerationOptions {
  prompt?: string;
  media?: VideoMedia[];
  referenceTaskType?: (typeof videoTaskTypes)[number];
  resolution?: (typeof videoResolutions)[number];
  ratio?: (typeof videoRatios)[number];
  duration?: number;
  audio?: boolean;
  watermark?: boolean;
  returnLastFrame?: boolean;
  outputFormat?: (typeof videoFormats)[number];
  abortSignal?: AbortSignal;
}

export type VideoTask = { taskId: string } & (
  | { status: 'queued' | 'running' }
  | { status: 'failed' | 'cancelled' | 'unknown'; error: string }
  | {
      status: 'succeeded';
      videoUrl: string;
      lastFrameUrl?: string;
      format: (typeof videoFormats)[number];
      duration?: number;
    }
);

export class VideoInputError extends Error {}

export interface VideoModel {
  readonly provider: string;
  readonly modelId: string;
  readonly pollingIntervalMs: number;
  /** Submit once. Query the returned ID to resume without a second generation. */
  doGenerate(options: VideoGenerationOptions): Promise<VideoTask>;
  getTask(
    taskId: string,
    options?: { abortSignal?: AbortSignal },
  ): Promise<VideoTask>;
  downloadVideo(url: string, signal: AbortSignal): Promise<Uint8Array>;
}
