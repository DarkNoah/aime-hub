import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plug, Plus } from 'lucide-react';
import { toast } from 'sonner';
import type { McpServer } from '@aime/shared/mcp';
import type { TranslationKey } from '@/i18n/config';
import { api } from '@/lib/rpc';
import { PageHeader } from '@/components/page-header';
import {
  ManagementCardGrid,
  ManagementCardsLoading,
  ManagementToolbar,
} from '@/components/management-cards';
import { Button } from '@/components/ui/button';
import { McpServerCard } from './components/server-card';
import { mcpErrorKey } from './api';
import { McpDialog, type McpAction } from './components/mcp-dialog';
import { McpToolsSheet } from './components/tools-sheet';

function endpoint(server: McpServer) {
  if (server.config.command) return server.config.command;
  try {
    const url = new URL(server.config.url!);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '';
  }
}

export function AdminMcpPage() {
  const { t } = useTranslation();
  const [servers, setServers] = useState<McpServer[]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<TranslationKey>();
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState('');
  const [action, setAction] = useState<McpAction>();
  const [toolsServer, setToolsServer] = useState<McpServer>();
  const [pending, setPending] = useState<string>();
  const submitting = useRef(false);
  const trigger = useRef<HTMLElement | null>(null);
  const createButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get('mcp_oauth');
    if (!outcome) return;
    url.searchParams.delete('mcp_oauth');
    url.searchParams.delete('server');
    window.history.replaceState(window.history.state, '', url);
    if (outcome === 'success') toast.success(t('mcp.oauth.success'));
    else
      toast.error(
        t(
          outcome === 'denied'
            ? 'mcp.oauth.denied'
            : outcome === 'connection-failed'
              ? 'mcp.oauth.connectionFailed'
              : 'mcp.oauth.failed',
        ),
      );
  }, [t]);

  useEffect(() => {
    const controller = new AbortController();
    void api.mcp.list(undefined, { signal: controller.signal }).then(
      (data) => {
        if (controller.signal.aborted) return;
        setServers(data);
        setError(undefined);
        setLoading(false);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(mcpErrorKey(cause));
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    const waiting = servers?.filter(
      (server) =>
        server.status === 'published' &&
        (server.connectionStatus === 'loading' ||
          (!server.config.oauth && server.connectionStatus === 'unloaded')),
    );
    if (!waiting?.length) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void Promise.allSettled(
        waiting.map((server) =>
          api.mcp.get(
            { params: { id: server.id } },
            { signal: controller.signal },
          ),
        ),
      ).then((results) => {
        if (controller.signal.aborted) return;
        const updates = new Map(
          results.flatMap((result) =>
            result.status === 'fulfilled'
              ? [[result.value.id, result.value] as const]
              : [],
          ),
        );
        setServers((current) =>
          current?.map((server) => {
            const update = updates.get(server.id);
            return update?.revision === server.revision ? update : server;
          }),
        );
      });
    }, 1500);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [servers]);

  function saved(items: McpServer[]) {
    setServers((current = []) => {
      const next = new Map(current.map((item) => [item.id, item]));
      items.forEach((item) => next.set(item.id, item));
      return [...next.values()].sort((a, b) => a.name.localeCompare(b.name));
    });
  }
  function open(next: McpAction, element: HTMLElement) {
    trigger.current = element;
    setAction(next);
  }
  function refresh() {
    setLoading(true);
    setRevision((value) => value + 1);
  }
  async function publish(server: McpServer, published: boolean) {
    if (submitting.current) return;
    submitting.current = true;
    setPending(server.id);
    try {
      saved([
        await api.mcp.status({
          params: { id: server.id },
          body: {
            revision: server.revision,
            status: published ? 'published' : 'draft',
          },
        }),
      ]);
      toast.success(t(published ? 'mcp.published' : 'mcp.unpublished'));
    } catch (cause) {
      toast.error(t(mcpErrorKey(cause)));
    } finally {
      submitting.current = false;
      setPending(undefined);
    }
  }
  async function authorize(server: McpServer) {
    if (submitting.current) return;
    submitting.current = true;
    setPending(server.id);
    try {
      const result = await api.mcp.authorize({
        params: { id: server.id },
        body: { revision: server.revision },
      });
      window.location.assign(result.authorizationUrl);
    } catch (cause) {
      toast.error(t(mcpErrorKey(cause)));
      submitting.current = false;
      setPending(undefined);
    }
  }
  async function disconnectOAuth(server: McpServer) {
    if (submitting.current) return;
    submitting.current = true;
    setPending(server.id);
    try {
      saved([
        await api.mcp.disconnectOAuth({
          params: { id: server.id },
          body: { revision: server.revision },
        }),
      ]);
      toast.success(t('mcp.oauth.disconnected'));
    } catch (cause) {
      toast.error(t(mcpErrorKey(cause)));
    } finally {
      submitting.current = false;
      setPending(undefined);
    }
  }
  async function loadTools(server: McpServer) {
    if (submitting.current) return;
    submitting.current = true;
    setPending(server.id);
    saved([{ ...server, connectionStatus: 'loading' }]);
    try {
      const result = await api.mcp.load({ params: { id: server.id } });
      saved([result]);
      toast.success(t('mcp.loadSuccess', { count: result.toolCount ?? 0 }));
    } catch (cause) {
      try {
        saved([await api.mcp.get({ params: { id: server.id } })]);
      } catch {
        saved([
          {
            ...server,
            connectionStatus: 'error',
            toolCount: undefined,
            description: undefined,
          },
        ]);
      }
      toast.error(t(mcpErrorKey(cause)));
    } finally {
      submitting.current = false;
      setPending(undefined);
    }
  }
  const query = search.trim().toLowerCase();
  const visible =
    servers?.filter((server) =>
      `${server.name} ${endpoint(server)}`.toLowerCase().includes(query),
    ) ?? [];
  const busy = !!pending || !!action || !!toolsServer || loading;

  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        title={t('nav.mcp')}
        description={t('mcp.description')}
        actions={
          <Button
            ref={createButton}
            disabled={busy || !!error}
            onClick={(event) => open({ kind: 'create' }, event.currentTarget)}
          >
            <Plus />
            {t('mcp.create')}
          </Button>
        }
      />
      <ManagementToolbar
        search={search}
        onSearch={setSearch}
        placeholder={t('mcp.search')}
        count={`${t('mcp.listTitle')} · ${servers?.length ?? 0}`}
        refreshLabel={t('mcp.refresh')}
        onRefresh={refresh}
        loading={loading}
        disabled={busy}
      />
      {error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-destructive/25 p-4 text-sm text-destructive"
        >
          <span>{t(error)}</span>
          <Button variant="outline" disabled={busy} onClick={refresh}>
            {t('mcp.retry')}
          </Button>
        </div>
      ) : null}
      {loading && !servers ? (
        <ManagementCardsLoading label={t('mcp.loading')} />
      ) : servers ? (
        visible.length ? (
          <ManagementCardGrid loading={loading}>
            {visible.map((server) => (
              <McpServerCard
                key={server.id}
                server={server}
                endpoint={endpoint(server)}
                busy={busy}
                pending={pending === server.id}
                onViewTools={(button) => {
                  trigger.current = button;
                  setToolsServer(server);
                }}
                onPublish={(checked) => void publish(server, checked)}
                onAuthorize={() => void authorize(server)}
                onDisconnect={() => void disconnectOAuth(server)}
                onLoad={() => void loadTools(server)}
                onEdit={(button) => open({ kind: 'edit', server }, button)}
                onDelete={(button) => open({ kind: 'delete', server }, button)}
              />
            ))}
          </ManagementCardGrid>
        ) : (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-6 py-16 text-center">
            <Plug className="size-7 text-muted-foreground" aria-hidden="true" />
            <h3 className="text-sm font-medium">
              {t(query ? 'mcp.noMatches' : 'mcp.empty')}
            </h3>
            <p className="max-w-sm text-sm text-muted-foreground">
              {t(query ? 'mcp.searchHint' : 'mcp.emptyHint')}
            </p>
            {!query ? (
              <Button
                variant="outline"
                disabled={busy}
                onClick={(event) =>
                  open({ kind: 'create' }, event.currentTarget)
                }
              >
                <Plus />
                {t('mcp.create')}
              </Button>
            ) : null}
          </div>
        )
      ) : null}
      {toolsServer ? (
        <McpToolsSheet
          key={toolsServer.id}
          server={toolsServer}
          onLoaded={(server) => saved([server])}
          onClose={() => setToolsServer(undefined)}
          restoreFocus={() => trigger.current?.focus()}
        />
      ) : null}
      {action ? (
        <McpDialog
          action={action}
          onClose={() => setAction(undefined)}
          onSaved={saved}
          onRemoved={(id) =>
            setServers((current) =>
              current?.filter((server) => server.id !== id),
            )
          }
          restoreFocus={() => {
            (trigger.current?.isConnected
              ? trigger.current
              : createButton.current
            )?.focus();
          }}
        />
      ) : null}
    </div>
  );
}
