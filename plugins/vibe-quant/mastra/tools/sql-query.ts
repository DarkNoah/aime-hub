import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { attachmentFileReference } from '@aime/shared/chat-attachments';
import { assertWorkspacePath } from '@app/plugin-sdk/workspace';
import { createTool } from '@mastra/core/tools';
import {
  CompositeFilesystem,
  type WorkspaceFilesystem,
} from '@mastra/core/workspace';
import { PluginTool, type PluginContext } from '@app/plugin-sdk/server';
import { z } from 'zod';
import {
  SqlQueryClient,
  readSqlPreview,
  type SqlExportFormat,
} from '../../server/sql-query.js';
import { quantToolContext, type QuantDependencies } from './context.js';

function exportTarget(savePath: string) {
  const file = attachmentFileReference(savePath);
  if (
    savePath.startsWith('/') ||
    file?.scope !== 'thread' ||
    file.kind !== 'file'
  )
    return {
      error: 'INVALID_EXPORT_PATH',
      message: '请提供会话工作区内的相对文件路径，例如 reports/prices.csv。',
    } as const;
  const format = posix.extname(file.path).slice(1).toLowerCase();
  if (format !== 'json' && format !== 'csv')
    return {
      error: 'UNSUPPORTED_EXPORT_FORMAT',
      message: '导出文件的扩展名必须为 .json 或 .csv。',
    } as const;
  return { path: file.path, format } as const;
}

// Capture a short excerpt from the same response being written, skipping JSONCompact metadata.
class ExportSample {
  private decoder = new TextDecoder();
  private prefix = '';
  private readingData: boolean;
  constructor(private format: SqlExportFormat) {
    this.readingData = format === 'csv';
  }

  add(chunk: Uint8Array) {
    if (this.prefix.length >= 1024) return;
    const text = this.prefix + this.decoder.decode(chunk, { stream: true });
    if (!this.readingData) {
      const marker = '"data":';
      const start = text.indexOf(marker);
      if (start < 0) {
        this.prefix = text.slice(1 - marker.length);
        return;
      }
      this.readingData = true;
      this.prefix = text.slice(
        start + marker.length,
        start + marker.length + 1024,
      );
    } else {
      this.prefix = text.slice(0, 1024);
    }
  }

  value() {
    if (!this.readingData) return '';
    // JSONCompact places each record on its own line. CSV values may contain newlines.
    const text =
      this.format === 'csv'
        ? this.prefix
        : this.prefix
            .trimStart()
            .slice(1)
            .trimStart()
            .split('\n', 1)[0]
            .replace(/,$/, '');
    if (this.format === 'json' && text.startsWith(']')) return '';
    const characters = Array.from(text);
    return characters.length > 256
      ? characters.slice(0, 256).join('') + '…'
      : text;
  }
}

async function saveExport(
  response: Response,
  filesystem: WorkspaceFilesystem,
  path: string,
  format: SqlExportFormat,
  signal?: AbortSignal,
) {
  const mount =
    filesystem instanceof CompositeFilesystem
      ? filesystem.getMountPathForPath(path)
      : '';
  const temporary = posix.join(mount ?? '', '.query-' + randomUUID() + '.part');
  const sample = new ExportSample(format);
  const reader = response.body!.getReader();
  let bytes = 0;
  let cleanup: string | undefined;
  try {
    signal?.throwIfAborted();
    const summary = JSON.parse(
      response.headers.get('X-ClickHouse-Summary') ?? '{}',
    );
    const filePath = filesystem.resolveAbsolutePath?.(path) ?? path;
    await filesystem.writeFile(temporary, '', { overwrite: false });
    cleanup = temporary;
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      sample.add(value);
      await filesystem.appendFile(temporary, value);
    }
    signal?.throwIfAborted();
    await assertWorkspacePath(filesystem, path);
    const parent = posix.dirname(path);
    if (parent !== '.') await filesystem.mkdir(parent, { recursive: true });
    signal?.throwIfAborted();
    await filesystem.moveFile(temporary, path, { overwrite: false });
    cleanup = path;
    signal?.throwIfAborted();
    cleanup = undefined;
    return {
      file_path: filePath,
      format,
      sample: sample.value(),
      size_bytes: bytes,
      ...(summary.result_rows != null && {
        row_count: Number(summary.result_rows),
      }),
    };
  } catch {
    return {
      error: 'SQL_EXPORT_FAILED',
      message: '导出未完成，请检查工作区写入权限或缩小查询范围后重试。',
    };
  } finally {
    // Cancelling an already failed response rejects with the original read error.
    await reader.cancel().catch(() => undefined);
    if (cleanup) await filesystem.deleteFile(cleanup, { force: true });
  }
}

export class SqlQueryTool extends PluginTool {
  constructor(context: PluginContext, get: () => QuantDependencies) {
    const run = quantToolContext(context, get);
    super(
      createTool({
        id: 'plugin_vibe_quant_sql_query',
        title: '执行 ClickHouse SQL 查询',
        description:
          '管理员执行单条只读 ClickHouse SQL，返回列名、类型和数据行。默认在量化主库执行。SHOW TABLES 列出主库表，SHOW TABLES FROM {news_db:Identifier} 列出资讯表，DESCRIBE TABLE 查看字段。省略 FORMAT。直接输出最多 4000 字符，截断时返回 truncated 和预览。可传相对路径 save_path（例如 reports/prices.csv），按 .json 或 .csv 扩展名导出完整结果，返回路径、样例、字节数和行数。',
        inputSchema: z.object({
          sql: z.string().describe('要执行的 ClickHouse 查询语句'),
          save_path: z
            .string()
            .optional()
            .describe(
              '可选。会话工作区内的新文件相对路径，扩展名为 .json 或 .csv。',
            ),
        }),
        execute: ({ sql, save_path }, execution) =>
          run(execution, async ({ config }, actor, signal) => {
            if (!actor.isAdmin)
              return {
                error: 'SQL_ADMIN_REQUIRED',
                message: '仅管理员可执行自定义 SQL 查询。',
              };
            const filesystem = execution?.workspace?.filesystem;
            const target =
              save_path === undefined ? undefined : exportTarget(save_path);
            if (target && 'error' in target) return target;
            if (target && !filesystem)
              return {
                error: 'SQL_EXPORT_UNAVAILABLE',
                message: '导出文件需要会话工作区。',
              };
            if (target && filesystem) {
              try {
                await assertWorkspacePath(filesystem, target.path);
                if (await filesystem.exists(target.path))
                  return {
                    error: 'SQL_EXPORT_FILE_EXISTS',
                    message: '该路径已存在，请指定新的文件路径。',
                  };
              } catch {
                return {
                  error: 'INVALID_EXPORT_PATH',
                  message:
                    '保存路径不可用，请选择当前工作区可写目录中的相对路径。',
                };
              }
              signal?.throwIfAborted();
            }
            const result = await new SqlQueryClient(config).open(
              sql,
              signal,
              target?.format,
            );
            if ('error' in result) return result;
            const { response } = result;
            return target && filesystem
              ? saveExport(
                  response,
                  filesystem,
                  target.path,
                  target.format,
                  signal,
                )
              : readSqlPreview(response);
          }),
      }),
    );
  }
}
