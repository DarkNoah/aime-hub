import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export function PreviewPagination({
  page,
  pages,
  onPageChange,
}: {
  page: number;
  pages: number;
  onPageChange: (page: number) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="icon-sm"
        title={t('files.previousPage')}
        aria-label={t('files.previousPage')}
        disabled={page <= 1 || !pages}
        onClick={() => onPageChange(page - 1)}
      >
        <ChevronLeft />
      </Button>
      <Input
        key={page}
        type="number"
        min={1}
        max={pages || 1}
        defaultValue={page}
        disabled={!pages}
        aria-label={t('files.pageNumber')}
        className="h-8 w-14 px-1 text-center text-xs tabular-nums"
        onBlur={(event) => {
          const next = event.currentTarget.valueAsNumber;
          const target = Number.isFinite(next)
            ? Math.max(1, Math.min(pages, Math.trunc(next)))
            : page;
          event.currentTarget.value = String(target);
          if (target !== page) onPageChange(target);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
        }}
      />
      <span
        className="px-1 text-xs text-muted-foreground tabular-nums"
        aria-live="polite"
      >
        / {pages || '—'}
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        title={t('files.nextPage')}
        aria-label={t('files.nextPage')}
        disabled={!pages || page >= pages}
        onClick={() => onPageChange(page + 1)}
      >
        <ChevronRight />
      </Button>
    </div>
  );
}
