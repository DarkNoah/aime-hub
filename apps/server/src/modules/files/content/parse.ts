import { extname } from 'node:path';
import type { OfficeContentNode, OfficeIssue } from 'officeparser';
import { includesPage, pageSelection } from './selection.js';
import { spreadsheetContent } from './spreadsheet.js';
import { zoomImage } from './image-zoom.js';
import { prepareModelImage } from './model-image.js';
import { readPdfPages } from './pdf-pages.js';
import { pdfText } from './pdf-text.js';
import { withAbortSignal } from '../../../lib/abort.js';
import { inspectImageFile, maxBinaryFileBytes } from '../binary-file.js';
import {
  fileContentFormat,
  fileNameForMimeType,
  legacyOfficeExtensions,
} from './formats.js';
import {
  FileContentError,
  type FileContent,
  type FileContentDependencies,
  type FileContentInput,
  type FileContentImage,
  type FileContentOptions,
} from './types.js';

const incompleteContentCodes = new Set([
  'TABLE_CELL_LIMIT_EXCEEDED',
  'REPEATED_CONTENT_LIMIT_EXCEEDED',
  'TABLE_GRID_LIMIT_EXCEEDED',
  'PDF_CONTENT_LIMIT_EXCEEDED',
  'PAGE_LOAD_FAILED',
  'CONTENT_PART_NOT_READ',
  'ALT_CHUNK_NOT_READ',
]);

function assertCompleteDocument(issues: OfficeIssue[]) {
  if (
    issues.some(
      (issue) =>
        issue.type === 'error' || incompleteContentCodes.has(issue.code),
    )
  )
    throw new FileContentError(
      'FILE_PARSE_INCOMPLETE',
      '文档部分内容未能完整解析，可能达到解析安全限制。请拆分文件或转换格式后重试。',
    );
}

function sectionHeading(text: string): OfficeContentNode {
  return {
    type: 'heading',
    text,
    metadata: { level: 2 },
    children: [{ type: 'text', text }],
  };
}

export function validateFileContentSize(size: number, allowEmpty = false) {
  if (!size && !allowEmpty)
    throw new FileContentError('FILE_EMPTY', '文件内容为空。');
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBinaryFileBytes)
    throw new FileContentError(
      'FILE_TOO_LARGE',
      '文件超过 200 MB，请拆分后读取。',
    );
}

/**
 * Convert file bytes to COMPLETE Markdown/text and optional image bytes for the current model.
 * No line/character budgets, model context limits, tool schemas or workspace needed.
 * Input/decompression safety limits reject the file instead of clipping content.
 */
export async function parseFileContent(
  input: FileContentInput,
  options: FileContentOptions = {},
  dependencies: FileContentDependencies = {},
): Promise<FileContent> {
  const signal = options.signal ?? new AbortController().signal;
  return withAbortSignal(signal, async () => {
    validateFileContentSize(input.data.byteLength, true);
    let data: Buffer = Buffer.from(input.data);
    const fileName = fileNameForMimeType(input.fileName, input.mimeType);
    const extension = extname(fileName).toLowerCase();
    const format = fileContentFormat(fileName);
    if (format && format.kind !== 'text') validateFileContentSize(data.length);
    const parameters = options.parameters ?? {};
    const pageRanges = pageSelection(parameters.pdf_pages, 'pdf_pages');
    const warnings: string[] = [];
    let metadata: Omit<FileContent, 'type' | 'format' | 'text'> = {
      fileName,
      mimeType:
        format?.mimeType ??
        (['.md', '.markdown'].includes(extension)
          ? 'text/markdown'
          : 'text/plain'),
      kind: format?.kind ?? ('text' as FileContent['kind']),
      size: data.length,
    };
    const textResult = (
      text: string,
      outputFormat: 'markdown' | 'text' = 'markdown',
    ): FileContent => ({
      ...metadata,
      type: 'text',
      format: outputFormat,
      text,
      ...(warnings.length ? { warnings: [...warnings] } : {}),
    });

    if (pageRanges !== undefined && metadata.kind !== 'pdf')
      throw new FileContentError(
        'INVALID_PAGE_RANGES',
        'pdf_pages 仅适用于 PDF。',
      );
    let image =
      metadata.kind === 'image' ? inspectImageFile(data, fileName) : undefined;
    if (parameters.image_zoom !== undefined) {
      if (!image)
        throw new FileContentError(
          'INVALID_FILE_PARAMETERS',
          'image_zoom 仅适用于图片。',
        );
      const { data: zoomed, ...zoomMetadata } = await zoomImage(
        data,
        image.fileName,
        parameters.image_zoom,
        signal,
      );
      data = zoomed;
      image = zoomMetadata;
    }
    if (image) metadata = { ...metadata, ...image, size: data.length };
    if (
      metadata.kind === 'pdf' &&
      !data.subarray(0, 1024).includes(Buffer.from('%PDF-'))
    )
      throw new FileContentError('FILE_INVALID_FORMAT', '文件不是有效的 PDF。');

    let pdf: Awaited<ReturnType<typeof readPdfPages>> | undefined;
    if (metadata.kind === 'pdf') {
      try {
        pdf = await readPdfPages(data, pageRanges, signal);
        metadata = {
          ...metadata,
          totalPages: pdf.totalPages,
          selectedPages: pdf.selectedPages,
        };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof FileContentError) throw error;
        // A provider may still recognize PDFs that the local parser cannot open.
        warnings.push('无法读取 PDF 页数，页码信息不可用。');
      }
    }

    if (
      parameters.image_base64 !== undefined &&
      typeof parameters.image_base64 !== 'boolean'
    )
      throw new FileContentError(
        'INVALID_FILE_PARAMETERS',
        'image_base64 应为布尔值。',
      );
    const ocrFileName = metadata.fileName;
    const noteImage = (notice: string) => {
      warnings.push(notice);
      metadata.imageNotice = (metadata.imageNotice ?? '') + notice;
    };
    let images: FileContentImage[] | undefined;
    if (
      image &&
      parameters.image_base64 !== false &&
      options.model?.modalitiesInput.includes('image') &&
      ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(
        image.mimeType,
      )
    ) {
      const { bytes, output, notice } = await prepareModelImage(
        data,
        image,
        options.model.reference,
        signal,
      );
      metadata = { ...metadata, ...output, size: bytes.length };
      if (notice) noteImage(notice);
      images = [
        {
          data: bytes.toString('base64'),
          mimeType: output.mimeType,
          fileName: output.fileName,
        },
      ];
    }
    if (metadata.kind === 'image' || metadata.kind === 'pdf') {
      let resolved:
        | Awaited<
            ReturnType<NonNullable<FileContentDependencies['resolveOcr']>>
          >
        | undefined;
      try {
        resolved = await dependencies.resolveOcr?.();
      } catch (error) {
        signal.throwIfAborted();
        if (
          metadata.kind !== 'pdf' &&
          !options.skipOcrErrors &&
          !(
            error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === 'OCR_NOT_CONFIGURED'
          )
        )
          throw error;
      }
      signal.throwIfAborted();
      if (
        metadata.kind === 'pdf' &&
        resolved?.model.local &&
        !resolved.model.requiresPageRendering
      ) {
        try {
          const text = await pdfText(data, pageRanges, signal, {
            requireAllPages: true,
          });
          if (text) return { ...textResult(text), textSource: 'pdf-text' };
        } catch (error) {
          signal.throwIfAborted();
          if (
            error instanceof FileContentError &&
            error.code === 'INVALID_PAGE_RANGES'
          )
            throw error;
        }
      }
      const limits = resolved?.model.imageLimits;
      // Check the OCR source, never the smaller model copy. Avoid starting the
      // local worker or loading its weights for images it cannot decode.
      if (
        image &&
        limits &&
        image.width * image.height > limits.maxInputPixels
      ) {
        const reason = `原图超过本地 OCR 的 ${limits.maxInputPixels / 10_000} 万像素输入限制`;
        if (!options.skipOcrErrors && !images)
          throw new FileContentError('OCR_IMAGE_TOO_LARGE', reason + '。');
        noteImage(reason + '，已跳过 OCR。');
      } else if (resolved) {
        try {
          const selectLocally =
            pageRanges !== undefined &&
            resolved.model.supportsPageRanges === false;
          const ocrData = selectLocally
            ? await (
                pdf ?? (await readPdfPages(data, pageRanges, signal))
              ).select()
            : data;
          validateFileContentSize(ocrData.byteLength);
          const result = await resolved.model.doOCR({
            input: { data: ocrData, fileName: ocrFileName },
            pageRanges: selectLocally ? undefined : pageRanges,
            abortSignal: signal,
          });
          if (metadata.kind === 'pdf' && !result.markdown.trim())
            throw new Error('OCR returned no PDF text');
          signal.throwIfAborted();
          if (
            image &&
            limits &&
            Math.max(image.width, image.height) > limits.maxImageSide
          )
            noteImage(
              `本地 OCR 已将识别用图片等比缩放至最长边 ${limits.maxImageSide} 像素。`,
            );
          return {
            ...textResult(result.markdown),
            textSource: 'ocr',
            images,
            model: resolved.reference,
            taskId: result.taskId,
            archiveUrl: result.archiveUrl,
            resultUrl: result.resultUrl,
          };
        } catch (error) {
          signal.throwIfAborted();
          if (
            error instanceof FileContentError &&
            error.code === 'INVALID_PAGE_RANGES'
          )
            throw error;
          if (
            metadata.kind !== 'pdf' &&
            !options.skipOcrErrors &&
            !(resolved.model.local && images?.length)
          ) {
            if (error instanceof FileContentError) throw error;
            throw new FileContentError(
              'OCR_FAILED',
              '文档识别失败，请检查文件及 OCR 模型配置。',
            );
          }
          // Never include provider error bodies or credentials in fallback warnings.
          warnings.push(
            metadata.kind === 'pdf'
              ? 'OCR 识别失败或未返回文字，已跳过 OCR，改用 PDF 本地文字提取。'
              : 'OCR 识别失败或不支持当前选项，已跳过 OCR。',
          );
        }
      } else if (metadata.kind === 'pdf' || options.skipOcrErrors) {
        warnings.push('OCR 未配置或不可用，已跳过 OCR。');
      }
      if (metadata.kind === 'image') {
        if (images) {
          const label =
            parameters.image_zoom !== undefined
              ? '选定区域放大后的图片'
              : metadata.imageNotice
                ? '处理后的图片'
                : '原始图片';
          const prefix =
            !options.skipOcrErrors && !resolved ? '未配置 OCR 模型，' : '';
          warnings.push(`${prefix}已提供${label}供当前模型读取。`);
          return { ...textResult(''), images };
        }
        if (options.skipOcrErrors) {
          warnings.push('未提取图片文字，当前读取结果不包含图片内容。');
          return textResult('');
        }
        throw new FileContentError(
          'OCR_NOT_CONFIGURED',
          '图片读取需要配置 OCR 模型，或选择支持图片输入的当前模型。BMP、TIFF、JP2 请配置 OCR 或转换为 PNG/JPEG。',
        );
      }
    }

    if (metadata.kind === 'pdf') {
      try {
        const text = await pdfText(data, pageRanges, signal);
        metadata = { ...metadata, textSource: 'pdf-text' };
        if (text.trim()) return textResult(text);
        if (options.skipOcrErrors) {
          warnings.push('PDF 中没有可靠的可读文本，已跳过需要 OCR 的内容。');
          return textResult('');
        }
        throw new FileContentError(
          'OCR_NOT_CONFIGURED',
          'PDF 中没有可靠的可读文本；扫描文档需要可用的 OCR 模型。',
        );
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof FileContentError) throw error;
        throw new FileContentError(
          'FILE_PARSE_FAILED',
          'PDF 本地文字提取失败，请检查文件或重试 OCR。',
        );
      }
    }

    if (metadata.kind === 'audio' || metadata.kind === 'video') {
      if (!dependencies.transcribe)
        throw new FileContentError(
          'ASR_NOT_CONFIGURED',
          '音视频读取需要配置默认 ASR 模型；视频仅分析音轨。',
        );
      try {
        const text = await dependencies.transcribe(data, signal);
        signal.throwIfAborted();
        return textResult(text, 'text');
      } catch {
        signal.throwIfAborted();
        throw new FileContentError(
          'ASR_FAILED',
          '音视频转写失败，请检查文件及 ASR 模型配置。',
        );
      }
    }

    if (metadata.kind === 'document') {
      try {
        const { OfficeParser } = await import('officeparser');
        signal.throwIfAborted();
        const document = await OfficeParser.parseOffice(data, {
          fileType: (extension === '.htm'
            ? 'html'
            : extension.slice(1)) as import('officeparser').SupportedFileType,
          abortSignal: signal,
          extractAttachments: false,
          includeRawContent: false,
          ocr: false,
          decompressionLimits: {
            maxUncompressedBytes: 64 * 1024 * 1024,
            maxZipEntries: 5000,
          },
        });
        signal.throwIfAborted();
        assertCompleteDocument(document.warnings);
        if (document.type === 'xlsx' || document.type === 'ods')
          return {
            ...textResult(''),
            ...spreadsheetContent(document.content, parameters),
          };
        const slides = pageSelection(parameters.ppt_slides, 'ppt_slides');
        if (slides) {
          if (!['pptx', 'odp'].includes(document.type))
            throw new FileContentError(
              'INVALID_FILE_PARAMETERS',
              'ppt_slides 仅适用于演示文稿。',
            );
          document.content = document.content.filter(
            (node) =>
              node.type === 'slide' &&
              includesPage(slides, node.metadata?.slideNumber ?? 0),
          );
          if (!document.content.length)
            throw new FileContentError(
              'INVALID_FILE_PARAMETERS',
              'ppt_slides 没有匹配的幻灯片。',
            );
        }
        // The generator omits these names/numbers by default. Preserve source boundaries.
        document.content = document.content.flatMap((node) => {
          const label =
            node.type === 'sheet'
              ? `Sheet: ${node.metadata?.sheetName ?? ''}`
              : node.type === 'slide'
                ? `Slide ${node.metadata?.slideNumber ?? ''}`
                : node.type === 'page'
                  ? `Page ${node.metadata?.pageNumber ?? ''}`
                  : undefined;
          return label ? [sectionHeading(label), node] : [node];
        });
        if (document.auxiliary?.headers?.length)
          document.content.unshift(
            sectionHeading('Headers'),
            ...document.auxiliary.headers,
          );
        if (document.auxiliary?.footers?.length)
          document.content.push(
            sectionHeading('Footers'),
            ...document.auxiliary.footers,
          );
        const { value, messages } = await document.to('md', {
          abortSignal: signal,
          generateIds: false,
          includeImages: 'none',
          // Markdown's default chart renderer omits chart data; retain its text.
          onNode: (node) => (node.type === 'chart' ? node.text : undefined),
        });
        signal.throwIfAborted();
        assertCompleteDocument(messages);
        return textResult(value);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof FileContentError) throw error;
        throw new FileContentError(
          'FILE_PARSE_FAILED',
          '文档解析失败，请检查文件是否损坏、加密或超过解压安全限制。',
        );
      }
    }
    if (legacyOfficeExtensions.has(extension))
      throw new FileContentError(
        'FILE_TYPE_UNSUPPORTED',
        '请将旧版 Office 文件转换为 DOCX、XLSX、PPTX 或 PDF 后再读取。',
      );
    try {
      const text = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(data);
      // eslint-disable-next-line no-control-regex -- Binary controls are not document text.
      if (/[\u0000-\u0008\u000e-\u001f]/.test(text))
        throw new Error('Binary input');
      return textResult(
        text,
        ['.md', '.markdown'].includes(extension) ? 'markdown' : 'text',
      );
    } catch {
      throw new FileContentError(
        'FILE_TYPE_UNSUPPORTED',
        '无法解析该二进制文件，请转换为文本、图片、PDF 或 Office 文档。',
      );
    }
  });
}
