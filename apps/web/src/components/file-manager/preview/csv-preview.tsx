import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollArea, ScrollBar } from '@/components/ui/scroll-area';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { CSV_COLUMN_LIMIT, CSV_ROW_LIMIT, parseCsvPreview } from './csv';
import { PreviewPagination } from './preview-pagination';
import TextPreview from './text-preview';
import type { PreviewRendererProps } from './types';

const pageSize = 50;

export default function CsvPreview(props: PreviewRendererProps) {
  const { t } = useTranslation();
  const { text = '', path, truncated } = props.data;
  const table = useMemo(
    () => parseCsvPreview(text, truncated),
    [text, truncated],
  );
  const viewport = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(1);

  if (!table) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <p role="alert" className="border-b bg-muted/40 px-3 py-2 text-xs">
          {t('files.csvInvalid')}
        </p>
        <div className="min-h-0 flex-1">
          <TextPreview {...props} />
        </div>
      </div>
    );
  }

  const { header, rows, columns, limited } = table;
  const pages = Math.ceil(rows.length / pageSize);
  const start = (page - 1) * pageSize;
  const labels = Array.from(
    { length: columns },
    (_, i) => header[i] || t('files.csvColumn', { number: i + 1 }),
  );
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-card">
      {limited && (
        <p className="border-b bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t('files.csvLimit', {
            rows: CSV_ROW_LIMIT,
            columns: CSV_COLUMN_LIMIT,
          })}
        </p>
      )}
      {!columns ? (
        <p className="p-5 text-center text-sm text-muted-foreground">
          {t(limited ? 'files.csvNoRecords' : 'files.csvEmpty')}
        </p>
      ) : (
        <>
          <ScrollArea
            className="min-h-0 flex-1"
            viewportProps={{ ref: viewport, tabIndex: 0 }}
          >
            <Table
              aria-label={t('files.csvPreview', { name: path })}
              className="border-separate border-spacing-0 text-xs tabular-nums"
            >
              <TableHeader className="sticky top-0 z-10 bg-muted">
                <TableRow>
                  <TableHead className="sticky left-0 w-10 border-r border-b bg-muted text-right">
                    #
                  </TableHead>
                  {labels.map((label, i) => (
                    <TableHead
                      key={i}
                      scope="col"
                      className="max-w-80 min-w-24 border-r border-b py-2 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere] last:border-r-0"
                    >
                      {label}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.slice(start, start + pageSize).map((row, index) => (
                  <TableRow key={start + index}>
                    <TableHead
                      scope="row"
                      className="sticky left-0 h-8 border-r border-b bg-card text-right font-normal tabular-nums select-none"
                    >
                      {start + index + 1}
                    </TableHead>
                    {labels.map((_, i) => (
                      <TableCell
                        key={i}
                        className="max-w-80 border-r border-b px-3 py-2 whitespace-pre-wrap [overflow-wrap:anywhere] last:border-r-0"
                      >
                        {row[i]}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <ScrollBar orientation="horizontal" />
          </ScrollArea>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 border-t px-3 py-1.5 text-xs text-muted-foreground tabular-nums">
            <span>{t('files.csvSize', { rows: rows.length, columns })}</span>
            {pages > 1 && (
              <PreviewPagination
                page={page}
                pages={pages}
                onPageChange={(next) => {
                  setPage(next);
                  viewport.current?.scrollTo({ top: 0 });
                }}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
