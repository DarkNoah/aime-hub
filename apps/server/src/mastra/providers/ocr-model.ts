// OCR is an application capability; the installed AI SDK has no OCR model contract.
export type OcrInput =
  | { url: string; data?: never; fileName?: never }
  | { data: Uint8Array; fileName: string; url?: never };

export type OcrOptions = {
  input: OcrInput;
  abortSignal?: AbortSignal;
  language?: string;
  forceOcr?: boolean;
  enableFormula?: boolean;
  enableTable?: boolean;
  pageRanges?: string;
  responseFormat?: 'json' | 'md';
  // Provider-specific recognition options (PaddleOCR: official optionalPayload).
  providerOptions?: Record<string, unknown>;
};

export type OcrResult = {
  markdown: string;
  // Original structured response, when the provider returns JSON.
  data?: unknown;
  archiveUrl?: string;
  // Some providers return structured results instead of a ZIP archive.
  resultUrl?: string;
  taskId: string;
};

export interface OcrModel {
  readonly provider: string;
  readonly modelId: string;
  readonly local?: boolean;
  /** Source pixel safety limit and the longest edge actually used for recognition. */
  readonly imageLimits?: { maxInputPixels: number; maxImageSide: number };
  /** Layout recognition needs rendered pages even when the PDF has a text layer. */
  readonly requiresPageRendering?: boolean;
  readonly supportsPageRanges?: boolean;
  doOCR(options: OcrOptions): Promise<OcrResult>;
}
