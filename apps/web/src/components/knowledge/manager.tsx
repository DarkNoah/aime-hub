import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BookOpen, Pencil, Plus, Trash2, Share2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  knowledgeLocked,
  type KnowledgeBase,
  type KnowledgeScope,
} from '@aime/shared/knowledge';
import { api, apiErrorCode } from '@/lib/rpc';
import { SharingDialog } from './sharing-dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { BaseDialog } from './base-dialog';
import { KnowledgeDocuments } from './documents';
import { knowledgeError } from './errors';

type KnowledgeLayout = 'page' | 'sidebar' | 'drawer';

export function KnowledgeManager({
  projectId,
  layout = 'page',
}: {
  projectId?: string;
  layout?: KnowledgeLayout;
}) {
  const compact = layout !== 'page';
  const { t } = useTranslation();
  const [scope, setScope] = useState<'personal' | 'shared'>('personal');
  return (
    <div
      className={compact ? 'flex h-full min-h-0 flex-col' : 'min-w-0 space-y-5'}
    >
      {!projectId && (
        <Tabs
          className={compact ? 'shrink-0 border-b px-3 py-2' : undefined}
          value={scope}
          onValueChange={(value) => setScope(value as typeof scope)}
        >
          <TabsList>
            <TabsTrigger value="personal">
              {t('knowledge.personal')}
            </TabsTrigger>
            <TabsTrigger value="shared">{t('knowledge.shared')}</TabsTrigger>
          </TabsList>
        </Tabs>
      )}
      <ScopedKnowledgeManager
        key={projectId ?? scope}
        scope={projectId ? { scope: 'project', projectId } : { scope }}
        layout={layout}
      />
    </div>
  );
}

function ScopedKnowledgeManager({
  scope,
  layout,
}: {
  scope: KnowledgeScope;
  layout: KnowledgeLayout;
}) {
  const compact = layout !== 'page';
  const { t } = useTranslation();
  const [bases, setBases] = useState<KnowledgeBase[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [retry, setRetry] = useState(0);
  const [editing, setEditing] = useState<KnowledgeBase | 'new'>();
  const [sharing, setSharing] = useState<KnowledgeBase>();
  const [deleting, setDeleting] = useState<KnowledgeBase>();
  const [busy, setBusy] = useState(false);
  const rebuildStates = useRef(new Map<string, boolean>());
  // The parent keys the manager by scope, preserving requests and dialogs within a scope.
  const [initialScope] = useState(scope);
  useEffect(() => {
    const c = new AbortController();
    void api.knowledge
      .list(initialScope, { signal: c.signal })
      .then((v) => {
        for (const b of v.bases)
          rebuildStates.current.set(b.id, knowledgeLocked(b));
        setBases(v.bases);
        setCanManage(v.canManage);
        setSelected((id) => id ?? v.bases[0]?.id);
        setError(undefined);
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e);
      })
      .finally(() => {
        if (!c.signal.aborted) setLoading(false);
      });
    return () => c.abort();
  }, [initialScope, retry]);
  const pollingIds = [
    ...new Set([selected, ...bases.filter(knowledgeLocked).map((b) => b.id)]),
  ]
    .filter(Boolean)
    .join(',');
  useEffect(() => {
    if (!pollingIds) return;
    const c = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const updates = await Promise.allSettled(
        pollingIds
          .split(',')
          .map((id) => api.knowledge.get({ id }, { signal: c.signal })),
      );
      if (c.signal.aborted) return;
      const successful: KnowledgeBase[] = [];
      const removed = new Set(
        updates.flatMap((result, index) =>
          result.status === 'rejected' &&
          ['KNOWLEDGE_NOT_FOUND', 'FORBIDDEN', 'PROJECT_NOT_FOUND'].includes(
            apiErrorCode(result.reason) ?? '',
          )
            ? [pollingIds.split(',')[index]!]
            : [],
        ),
      );
      if (removed.size) {
        setSelected((id) => (id && removed.has(id) ? undefined : id));
        setEditing((current) =>
          current && current !== 'new' && removed.has(current.id)
            ? undefined
            : current,
        );
        setSharing((current) =>
          current && removed.has(current.id) ? undefined : current,
        );
        setDeleting((current) =>
          current && removed.has(current.id) ? undefined : current,
        );
      }
      for (const result of updates)
        if (result.status === 'fulfilled') {
          const b = result.value;
          if (rebuildStates.current.get(b.id) && !knowledgeLocked(b)) {
            if (b.rebuild?.status === 'failed')
              toast.error(t('knowledge.rebuildFailed'));
            else toast.success(t('knowledge.rebuildDone'));
          }
          rebuildStates.current.set(b.id, knowledgeLocked(b));
          successful.push(b);
        }
      setBases((current) =>
        current
          .filter((b) => !removed.has(b.id))
          .map((b) => successful.find((u) => u.id === b.id) ?? b),
      );
      timer = setTimeout(() => void poll(), 2500);
    }
    timer = setTimeout(() => void poll(), 1000);
    return () => {
      c.abort();
      clearTimeout(timer);
    };
  }, [pollingIds, t]);
  function saved(base: KnowledgeBase) {
    rebuildStates.current.set(base.id, knowledgeLocked(base));
    setBases((current) =>
      current.some((b) => b.id === base.id)
        ? current.map((b) => (b.id === base.id ? base : b))
        : [base, ...current],
    );
    setSelected(base.id);
  }
  async function remove() {
    if (!deleting || busy) return;
    setBusy(true);
    try {
      await api.knowledge.remove({ id: deleting.id });
      setBases((current) => current.filter((b) => b.id !== deleting.id));
      if (selected === deleting.id)
        setSelected(bases.find((b) => b.id !== deleting.id)?.id);
      setDeleting(undefined);
      toast.success(t('knowledge.saved'));
    } catch (e) {
      toast.error(t(knowledgeError(e)));
    } finally {
      setBusy(false);
    }
  }
  async function toggle(base: KnowledgeBase, enabled: boolean) {
    setBusy(true);
    try {
      const updated = await api.knowledge.update({
        id: base.id,
        data: { enabled },
      });
      setBases((current) =>
        current.map((b) => (b.id === updated.id ? updated : b)),
      );
      toast.success(t('knowledge.saved'));
    } catch (e) {
      toast.error(t(knowledgeError(e)));
    } finally {
      setBusy(false);
    }
  }
  const base = bases.find((b) => b.id === selected);
  if (loading)
    return (
      <p role="status" className={compact ? 'p-4' : undefined}>
        {t('knowledge.loading')}
      </p>
    );
  if (error)
    return (
      <div role="alert" className={cn('space-y-3', compact && 'p-4')}>
        <p>{t(knowledgeError(error))}</p>
        <Button
          variant="outline"
          onClick={() => {
            setLoading(true);
            setRetry((n) => n + 1);
          }}
        >
          {t('knowledge.retry')}
        </Button>
      </div>
    );

  function renderBaseBadges(b: KnowledgeBase) {
    return (
      <>
        {b.scope !== 'project' && (
          <Badge variant="outline">
            {t(`knowledge.sharing.${b.sharingMode}`)}
          </Badge>
        )}
        <Badge variant="secondary">
          {t(`knowledge.permission.${b.permission}`)}
        </Badge>
      </>
    );
  }
  function renderBaseActions(b: KnowledgeBase) {
    if (!b.canManage)
      return (
        !compact &&
        !b.enabled && (
          <Badge variant="secondary" className="mt-2">
            {t('knowledge.disabled')}
          </Badge>
        )
      );
    return (
      <div
        className={cn(
          'flex flex-wrap items-center justify-between',
          compact ? 'gap-1' : 'mt-3',
        )}
      >
        <Switch
          checked={b.enabled}
          disabled={busy || knowledgeLocked(b)}
          aria-label={t('knowledge.toggleBase', { name: b.name })}
          onCheckedChange={(enabled) => void toggle(b, enabled)}
        />
        <div className="flex">
          {b.canShare && (
            <Button
              variant="ghost"
              size="icon-sm"
              title={t('knowledge.sharing')}
              aria-label={t('knowledge.sharing')}
              disabled={knowledgeLocked(b)}
              onClick={() => setSharing(b)}
            >
              <Share2 />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            title={t('knowledge.edit')}
            aria-label={t('knowledge.edit')}
            disabled={knowledgeLocked(b)}
            onClick={() => setEditing(b)}
          >
            <Pencil />
          </Button>
          {b.canDelete && (
            <Button
              variant="ghost"
              size="icon-sm"
              title={t('knowledge.delete')}
              aria-label={t('knowledge.delete')}
              disabled={knowledgeLocked(b)}
              onClick={() => setDeleting(b)}
            >
              <Trash2 />
            </Button>
          )}
        </div>
      </div>
    );
  }

  const createButton = canManage && (
    <Button
      variant="ghost"
      size={layout === 'drawer' ? 'icon' : 'icon-sm'}
      aria-label={t('knowledge.create')}
      title={t('knowledge.create')}
      onClick={() => setEditing('new')}
    >
      <Plus />
    </Button>
  );

  const details = base ? (
    <KnowledgeDocuments
      key={base.id}
      base={base}
      sidebar={
        compact
          ? {
              badges: renderBaseBadges(base),
              actions: renderBaseActions(base),
              hideTitle: layout === 'drawer',
            }
          : undefined
      }
    />
  ) : (
    <div
      className={cn(
        'flex min-h-80 flex-col items-center justify-center rounded-xl border border-dashed text-center',
        compact ? 'p-3' : 'p-8',
      )}
    >
      <BookOpen className="mb-4 size-10 text-muted-foreground/60" />
      <h2 className="font-medium">{t('knowledge.empty')}</h2>
      <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
        {t('knowledge.emptyHint')}
      </p>
      {canManage && (
        <Button className="mt-5" onClick={() => setEditing('new')}>
          <Plus />
          {t('knowledge.create')}
        </Button>
      )}
    </div>
  );

  return (
    <>
      <div
        className={cn(
          'min-w-0',
          layout === 'page' && 'grid gap-7 lg:grid-cols-[260px_minmax(0,1fr)]',
          layout === 'sidebar' &&
            'grid min-h-0 flex-1 grid-cols-[clamp(5.5rem,30%,14rem)_minmax(0,1fr)] grid-rows-[minmax(0,1fr)]',
          layout === 'drawer' && 'flex min-h-0 flex-1 flex-col',
        )}
      >
        {layout === 'drawer' ? (
          bases.length > 0 && (
            <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
              <Select value={selected ?? ''} onValueChange={setSelected}>
                <SelectTrigger
                  className="min-w-0 flex-1 font-medium [&_[data-slot=select-value]]:min-w-0"
                  aria-label={t('nav.knowledge')}
                >
                  <SelectValue placeholder={t('nav.knowledge')}>
                    <span className="truncate">{base?.name}</span>
                  </SelectValue>
                </SelectTrigger>
                <SelectContent
                  position="popper"
                  className="w-(--radix-select-trigger-width)"
                >
                  {bases.map((b) => (
                    <SelectItem
                      key={b.id}
                      value={b.id}
                      textValue={b.name}
                      className="min-h-10"
                    >
                      <span className="[overflow-wrap:anywhere]">{b.name}</span>
                      {!b.enabled && (
                        <Badge variant="secondary">
                          {t('knowledge.disabled')}
                        </Badge>
                      )}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {createButton}
            </div>
          )
        ) : (
          <aside
            className={cn(
              'min-w-0',
              compact
                ? '@container/bases flex min-h-0 flex-col border-r bg-muted/20'
                : 'space-y-4',
              compact && !bases.length && 'hidden',
            )}
          >
            <div
              className={cn(
                'flex items-center justify-between',
                compact && 'p-2',
              )}
            >
              <h2 className="flex min-w-0 items-center gap-2 text-sm font-medium">
                <BookOpen
                  className={cn(
                    'size-4 shrink-0',
                    compact && 'hidden @[7rem]/bases:block',
                  )}
                />
                <span
                  className={
                    compact
                      ? 'sr-only @[12rem]/bases:not-sr-only @[12rem]/bases:truncate'
                      : undefined
                  }
                >
                  {t(`knowledge.${scope.scope}`)}
                </span>
                <Badge
                  variant="secondary"
                  className={compact ? 'px-1.5' : undefined}
                >
                  {bases.length}
                </Badge>
              </h2>
              {createButton}
            </div>
            <ScrollArea
              className={compact ? 'min-h-0 flex-1' : undefined}
              viewportProps={{
                className: cn('[&>div]:block!', !compact && 'max-h-[65vh]'),
              }}
            >
              <div
                className={compact ? 'space-y-1 px-1 pb-2' : 'space-y-2 pr-2'}
              >
                {bases.map((b) => (
                  <div
                    key={b.id}
                    className={cn(
                      compact ? 'rounded-md' : 'rounded-lg border p-3',
                      selected === b.id
                        ? compact
                          ? 'bg-accent text-primary'
                          : 'border-primary/30 bg-primary/5'
                        : 'border-transparent hover:bg-muted/50',
                    )}
                  >
                    <button
                      aria-pressed={selected === b.id}
                      className={cn(
                        'block w-full text-left',
                        compact &&
                          'rounded-md p-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                      )}
                      title={compact ? b.name : undefined}
                      onClick={() => setSelected(b.id)}
                    >
                      <span
                        className={cn(
                          'text-sm font-medium [overflow-wrap:anywhere]',
                          compact ? 'line-clamp-2' : 'block',
                        )}
                      >
                        {b.name}
                      </span>
                      {!compact && (
                        <span className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">
                          {b.description ||
                            t(
                              b.embeddingModel
                                ? 'knowledge.hybrid'
                                : 'knowledge.bm25',
                            )}
                        </span>
                      )}
                      {compact && !b.enabled && (
                        <Badge className="mt-1" variant="secondary">
                          {t('knowledge.disabled')}
                        </Badge>
                      )}
                    </button>
                    {!compact && (
                      <>
                        <div className="mt-2 flex flex-wrap gap-1">
                          {renderBaseBadges(b)}
                        </div>
                        {renderBaseActions(b)}
                      </>
                    )}
                  </div>
                ))}
              </div>
            </ScrollArea>
          </aside>
        )}
        {compact ? (
          <ScrollArea
            key={base?.id}
            className={cn(
              'min-h-0 min-w-0 flex-1',
              !bases.length && 'col-span-2',
            )}
            viewportProps={{ className: '[&>div]:block!' }}
          >
            <div className="p-3">{details}</div>
          </ScrollArea>
        ) : (
          details
        )}
      </div>
      {editing && (
        <BaseDialog
          key={editing === 'new' ? 'new' : editing.id}
          scope={scope}
          base={
            editing === 'new'
              ? undefined
              : (bases.find((b) => b.id === editing.id) ?? editing)
          }
          onClose={() => setEditing(undefined)}
          onSaved={saved}
        />
      )}
      {sharing && (
        <SharingDialog
          base={bases.find((b) => b.id === sharing.id) ?? sharing}
          onClose={() => setSharing(undefined)}
          onSaved={(updated) => {
            if (scope.scope === 'shared' && updated.sharingMode === 'private') {
              setBases((current) => current.filter((b) => b.id !== updated.id));
              if (selected === updated.id) setSelected(undefined);
            } else saved(updated);
          }}
        />
      )}
      {deleting && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setDeleting(undefined);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('knowledge.delete')}</DialogTitle>
              <DialogDescription>
                {t('knowledge.deleteBaseHint', { name: deleting.name })}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setDeleting(undefined)}
              >
                {t('knowledge.cancel')}
              </Button>
              <Button
                variant="destructive"
                disabled={
                  busy ||
                  !!bases.find(
                    (b) => b.id === deleting.id && knowledgeLocked(b),
                  )
                }
                onClick={() => void remove()}
              >
                {t('knowledge.delete')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
