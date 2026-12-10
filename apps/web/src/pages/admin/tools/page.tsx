import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import type { ToolConfig } from '@aime/shared/tools';
import type { ProviderSummary } from '@aime/shared/providers';
import type { TranslationKey } from '@/i18n/config';
import { api } from '@/lib/rpc';
import { PageHeader } from '@/components/page-header';
import { LoadingState } from '@/components/loading-state';
import { Button } from '@/components/ui/button';
import { ToolCard } from './components/tool-card';
import { ToolTestDialog } from './components/tool-test-dialog';
import { WebToolDialog } from './components/web-tool-dialog';
import { ModelToolDialog } from './components/model-tool-dialog';
import { toolErrorKey } from './api';

export function AdminToolsPage() {
  const { t } = useTranslation();
  const [data, setData] = useState<{
    tools: ToolConfig[];
    providers: ProviderSummary[];
  }>();
  const [error, setError] = useState<TranslationKey>();
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<ToolConfig>();
  const [testing, setTesting] = useState<ToolConfig>();
  const [pending, setPending] = useState<Set<string>>(new Set());
  const changing = useRef(new Set<string>());
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      api.tools.list(undefined, { signal: controller.signal }),
      api.providers.list(undefined, { signal: controller.signal }),
    ]).then(
      ([tools, providers]) => {
        if (!controller.signal.aborted) {
          setData({ tools, providers });
          setLoading(false);
          setError(undefined);
        }
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(toolErrorKey(cause));
          setLoading(false);
        }
      },
    );
    return () => controller.abort();
  }, [revision]);
  function refresh() {
    setLoading(true);
    setRevision((value) => value + 1);
  }
  function saved(tool: ToolConfig) {
    setData((current) =>
      current
        ? {
            ...current,
            tools: current.tools.map((item) =>
              item.id === tool.id ? tool : item,
            ),
          }
        : current,
    );
  }
  async function setEnabled(tool: ToolConfig, enabled: boolean) {
    if (changing.current.has(tool.id)) return;
    changing.current.add(tool.id);
    setPending(new Set(changing.current));
    try {
      saved(
        await api.tools.setEnabled({
          params: { toolId: tool.id },
          body: { enabled },
        }),
      );
      toast.success(t('tools.saved'));
    } catch (cause) {
      toast.error(t(toolErrorKey(cause, tool.id)));
    } finally {
      changing.current.delete(tool.id);
      setPending(new Set(changing.current));
    }
  }
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        title={t('nav.tools')}
        description={t('tools.description')}
        actions={
          <Button asChild variant="outline">
            <Link to="/admin/providers">{t('tools.manageProviders')}</Link>
          </Button>
        }
      />
      <div className="flex items-center justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-sm font-medium">{t('tools.listTitle')}</h2>
          <p className="text-xs text-muted-foreground">
            {t('tools.applyHint')}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          disabled={loading || !!selected || !!testing || pending.size > 0}
          onClick={refresh}
          aria-label={t('tools.refresh')}
        >
          <RefreshCw className={loading ? 'animate-spin' : undefined} />
        </Button>
      </div>
      {error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-destructive/25 p-4 text-sm text-destructive"
        >
          <span>{t(error)}</span>
          <Button
            variant="outline"
            disabled={loading || pending.size > 0}
            onClick={refresh}
          >
            {t('tools.retry')}
          </Button>
        </div>
      ) : null}
      {loading && !data ? (
        <LoadingState />
      ) : data ? (
        <div role="list" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {data.tools.map((tool) => (
            <ToolCard
              key={tool.id}
              tool={tool}
              providers={data.providers}
              busy={loading || pending.has(tool.id)}
              onToggle={(enabled) => void setEnabled(tool, enabled)}
              onConfigure={(button) => {
                trigger.current = button;
                setSelected(tool);
              }}
              onTest={(button) => {
                trigger.current = button;
                setTesting(tool);
              }}
            />
          ))}
        </div>
      ) : null}
      {testing && (
        <ToolTestDialog
          key={testing.id}
          tool={testing}
          onClose={() => setTesting(undefined)}
          restoreFocus={() => trigger.current?.focus()}
        />
      )}
      {selected?.kind === 'image_gen' ||
      selected?.kind === 'extract' ||
      selected?.kind === 'read_file' ||
      selected?.kind === 'speech' ||
      selected?.kind === 'transcriptions' ? (
        <ModelToolDialog
          tool={selected}
          onClose={() => setSelected(undefined)}
          restoreFocus={() => trigger.current?.focus()}
          onSaved={saved}
        />
      ) : selected &&
        (selected.kind === 'web_search' || selected.kind === 'web_fetch') &&
        data ? (
        <WebToolDialog
          tool={selected}
          providers={data.providers}
          onClose={() => setSelected(undefined)}
          restoreFocus={() => trigger.current?.focus()}
          onSaved={saved}
        />
      ) : null}
    </div>
  );
}
