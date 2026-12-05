import { useEffect, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { MessageSquare, Search } from 'lucide-react';
import type { ThreadSearchHit, ThreadSearchPage } from '@aime/shared/threads';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { chatApi, chatErrorKey } from './api';

function Highlight({ text, keyword }: { text: string; keyword: string }) {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.split(new RegExp(`(${escaped})`, 'iu')).map((part, index) =>
    index % 2 ? (
      <mark key={index} className="rounded-sm bg-primary/15 text-foreground">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

function SearchResults({
  keyword,
  projectId,
  onSelect,
}: {
  keyword: string;
  projectId?: string;
  onSelect: (hit: ThreadSearchHit) => void;
}) {
  const { t } = useTranslation();
  const [page, setPage] = useState(0);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<ThreadSearchPage | null>(null);
  const [error, setError] = useState<ReturnType<typeof chatErrorKey> | null>(
    null,
  );
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(
      async () => {
        try {
          const found = await chatApi.search(
            keyword,
            page,
            projectId,
            controller.signal,
          );
          if (!controller.signal.aborted) setResult(found);
        } catch (cause) {
          if (!controller.signal.aborted) setError(chatErrorKey(cause));
        }
      },
      page === 0 && retry === 0 ? 250 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [keyword, page, projectId, retry]);

  function changePage(next: number) {
    setResult(null);
    setError(null);
    setPage(next);
  }

  if (error)
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-3 py-3 text-sm"
      >
        {t(error)}
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setError(null);
            setRetry(retry + 1);
          }}
        >
          {t('providers.retry')}
        </Button>
      </div>
    );
  if (!result)
    return (
      <p role="status" className="py-3 text-sm text-muted-foreground">
        {t('chat.loading')}
      </p>
    );
  return (
    <>
      {result.threads.length ? (
        <ScrollArea
          viewportProps={{
            className:
              'max-h-[min(50dvh,24rem)] overscroll-contain [&>div]:block!',
          }}
        >
          <ul className="divide-y">
            {result.threads.map((hit) => (
              <li key={hit.id}>
                <button
                  type="button"
                  className="flex w-full items-start gap-3 rounded-md p-3 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() => onSelect(hit)}
                >
                  <MessageSquare
                    aria-hidden
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0">
                    <span className="block break-words text-sm font-medium">
                      <Highlight
                        text={hit.title || t('chat.new')}
                        keyword={keyword}
                      />
                    </span>
                    {hit.snippet && (
                      <span className="mt-1 block wrap-anywhere text-sm leading-relaxed text-muted-foreground">
                        <Highlight text={hit.snippet} keyword={keyword} />
                      </span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </ScrollArea>
      ) : (
        <p role="status" className="py-3 text-sm text-muted-foreground">
          {t('chat.noMatchingThreads')}
        </p>
      )}
      {(page > 0 || result.hasMore) && (
        <div className="flex justify-end gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!page}
            onClick={() => changePage(page - 1)}
          >
            {t('files.previousPage')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!result.hasMore}
            onClick={() => changePage(page + 1)}
          >
            {t('files.nextPage')}
          </Button>
        </div>
      )}
    </>
  );
}

export function ThreadSearchDialog({
  projectId,
  onNavigate,
  className,
}: {
  projectId?: string;
  onNavigate?: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const keyword = query.trim();
  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) setQuery('');
  }
  function select(hit: ThreadSearchHit) {
    changeOpen(false);
    if (hit.projectId)
      void navigate({
        to: '/projects/$projectId/threads/$threadId',
        params: { projectId: hit.projectId, threadId: hit.id },
      });
    else
      void navigate({ to: '/threads/$threadId', params: { threadId: hit.id } });
    onNavigate?.();
  }
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button
          variant="outline"
          size="icon-sm"
          className={className}
          aria-label={t('chat.searchTitle')}
          title={t('chat.searchTitle')}
        >
          <Search aria-hidden="true" className="size-4" />
        </Button>
      </DialogTrigger>
      <DialogContent className="min-w-0 sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('chat.searchTitle')}</DialogTitle>
          <DialogDescription>
            {t(projectId ? 'chat.searchProjectHint' : 'chat.searchHint')}
          </DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            className="pl-9"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            type="search"
            maxLength={200}
            aria-label={t('chat.searchThreads')}
            placeholder={t('chat.searchThreads')}
          />
        </div>
        {open && keyword && (
          <SearchResults
            key={JSON.stringify([projectId, keyword])}
            keyword={keyword}
            projectId={projectId}
            onSelect={select}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
