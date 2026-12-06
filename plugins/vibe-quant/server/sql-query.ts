import { ClickHouseClient } from './clickhouse-client.js';

const maxPreviewRows = 500;
const maxPreviewBytes = 128 * 1024;
const sqlPreviewCharacters = 4000;
export type SqlExportFormat = 'json' | 'csv';

const errorHints: Record<number, string> = {
  47: '找不到列或标识符，请用 DESCRIBE TABLE 查看字段。',
  60: '找不到表，请用 SHOW TABLES 核对表名。',
  62: 'SQL 语法错误，请提交单条查询。',
  81: '找不到数据库，请用 SHOW DATABASES 核对库名。',
  159: '查询超时，请缩小查询范围。',
  164: '只读查询无法执行写入或更改查询设置。',
  241: '查询超出内存限制，请缩小查询范围。',
  497: 'ClickHouse 账号没有执行此查询的权限。',
};

interface CompactResult {
  meta: { name: string; type: string }[];
  data: unknown[][];
  totals?: unknown[];
  extremes?: { min: unknown[]; max: unknown[] };
}

export class SqlQueryClient extends ClickHouseClient {
  async open(sql: string, signal?: AbortSignal, format?: SqlExportFormat) {
    if (Buffer.byteLength(sql) > 64 * 1024)
      return { error: 'INVALID_SQL', message: 'SQL 长度超过 64 KiB。' };
    // Sticky matching removes only consecutive whitespace and comments at the start.
    const statement = sql.replace(
      /\s+|--[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?\*\//gy,
      '',
    );
    if (!/^(?:SELECT|WITH|SHOW|DESCRIBE|DESC|EXISTS)\b/i.test(statement))
      return {
        error: 'INVALID_SQL',
        message: '请输入一条 SELECT、WITH、SHOW、DESCRIBE 或 EXISTS 查询。',
      };
    const outputFormat = format === 'csv' ? 'CSVWithNames' : 'JSONCompact';
    const url = new URL(this.config.clickhouseUrl);
    url.search = new URLSearchParams({
      database: this.config.clickhouseDatabase,
      param_market_db: this.config.clickhouseDatabase,
      param_news_db: this.config.newsDatabase,
      default_format: outputFormat,
      wait_end_of_query: '1',
      cancel_http_readonly_queries_on_client_close: '1',
      max_threads: '2',
      max_block_size: format ? '8192' : '512',
      max_execution_time: '12',
      max_memory_usage: String(256 * 1024 * 1024),
      ...(format
        ? {}
        : {
            max_result_rows: String(maxPreviewRows + 1),
            max_result_bytes: String(maxPreviewBytes),
          }),
      result_overflow_mode: format ? 'throw' : 'break',
      readonly: '1',
    }).toString();
    // The database bounds execution time. Large exports may need longer to reach disk.
    const requestSignal = format
      ? (signal ?? null)
      : AbortSignal.any([
          AbortSignal.timeout(15_000),
          ...(signal ? [signal] : []),
        ]);
    const response = await this.post(url, statement, requestSignal);
    if (!response.ok) {
      await response.body?.cancel();
      const code = Number(response.headers.get('X-ClickHouse-Exception-Code'));
      if (!code) throw new Error('ClickHouse request failed');
      return {
        error: 'SQL_QUERY_FAILED',
        code,
        message:
          errorHints[code] ?? 'ClickHouse 拒绝了查询，请检查 SQL 和数据类型。',
      };
    }
    if (response.headers.get('X-ClickHouse-Format') !== outputFormat) {
      await response.body?.cancel();
      return {
        error: 'SQL_RESULT_FORMAT',
        message: '请省略 SQL 的 FORMAT 子句。',
      };
    }
    // Hono can replace global Response without changing what Node fetch returns.
    return { response };
  }
}

function clippedPreview(text: string) {
  const result = {
    truncated: true,
    message: '仅显示部分查询结果，可传入 save_path 导出完整数据。',
    preview: '',
  };
  let remaining = sqlPreviewCharacters - JSON.stringify(result).length;
  for (const character of text) {
    // Include JSON escaping in the tool-output budget and preserve surrogate pairs.
    remaining -= JSON.stringify(character).length - 2;
    if (remaining < 0) break;
    result.preview += character;
  }
  return result;
}

export async function readSqlPreview(response: Response) {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.byteLength > maxPreviewBytes) {
      chunks.push(value.subarray(0, maxPreviewBytes - bytes));
      await reader.cancel();
      return clippedPreview(Buffer.concat(chunks).toString('utf8'));
    }
    chunks.push(value);
    bytes += value.byteLength;
  }
  const parsed: CompactResult = JSON.parse(
    Buffer.concat(chunks).toString('utf8'),
  );
  const rows = parsed.data.slice(0, maxPreviewRows);
  const result = {
    columns: parsed.meta,
    rows,
    row_count: rows.length,
    ...(parsed.totals && { totals: parsed.totals }),
    ...(parsed.extremes && { extremes: parsed.extremes }),
  };
  const text = JSON.stringify(result);
  const summary = JSON.parse(
    response.headers.get('X-ClickHouse-Summary') ?? '{}',
  );
  if (
    parsed.data.length > maxPreviewRows ||
    Number(summary.result_bytes) >= maxPreviewBytes ||
    text.length > sqlPreviewCharacters
  )
    return clippedPreview(text);
  return result;
}
