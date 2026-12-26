import {
  Globe,
  LogIn,
  Pencil,
  Plug,
  Terminal,
  Trash2,
  Unplug,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { McpServer } from '@aime/shared/mcp';
import {
  ManagementCard,
  ManagementCardTrigger,
} from '@/components/management-cards';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';

export function McpServerCard({
  server,
  endpoint,
  busy,
  pending,
  onViewTools,
  onPublish,
  onAuthorize,
  onDisconnect,
  onLoad,
  onEdit,
  onDelete,
}: {
  server: McpServer;
  endpoint: string;
  busy: boolean;
  pending: boolean;
  onViewTools: (button: HTMLButtonElement) => void;
  onPublish: (checked: boolean) => void;
  onAuthorize: () => void;
  onDisconnect: () => void;
  onLoad: () => void;
  onEdit: (button: HTMLButtonElement) => void;
  onDelete: (button: HTMLButtonElement) => void;
}) {
  const { t } = useTranslation();
  const published = server.status === 'published';
  const authorized = server.authStatus === 'authorized';
  const editLabel = t('mcp.editNamed', { name: server.name });
  const deleteLabel = t('mcp.deleteNamed', { name: server.name });
  return (
    <ManagementCard
      title={server.name}
      icon={server.config.command ? Terminal : Globe}
      status={
        <Switch
          className="relative z-10"
          checked={published}
          disabled={busy}
          aria-label={t('mcp.publishNamed', { name: server.name })}
          onCheckedChange={onPublish}
        />
      }
      trigger={
        <ManagementCardTrigger
          disabled={busy}
          aria-label={
            published ? t('mcp.toolsNamed', { name: server.name }) : editLabel
          }
          onClick={(event) =>
            (published ? onViewTools : onEdit)(event.currentTarget)
          }
        >
          {t(published ? 'mcp.tools' : 'mcp.edit')}
        </ManagementCardTrigger>
      }
      actions={
        <>
          {published && (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={busy || server.connectionStatus === 'loading'}
                aria-label={t('mcp.loadNamed', { name: server.name })}
                title={t(
                  server.connectionStatus === 'loaded'
                    ? 'mcp.reload'
                    : 'mcp.load',
                )}
                onClick={onLoad}
              >
                <Plug
                  className={
                    pending
                      ? 'animate-pulse motion-reduce:animate-none'
                      : undefined
                  }
                />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={busy}
                aria-label={editLabel}
                title={editLabel}
                onClick={(event) => onEdit(event.currentTarget)}
              >
                <Pencil />
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            className="hover:text-destructive"
            disabled={busy}
            aria-label={deleteLabel}
            title={deleteLabel}
            onClick={(event) => onDelete(event.currentTarget)}
          >
            <Trash2 />
          </Button>
        </>
      }
    >
      <p
        className="truncate font-mono text-xs text-muted-foreground"
        title={endpoint}
      >
        {endpoint}
      </p>
      <div className="flex flex-wrap gap-1.5">
        <Badge variant={published ? 'default' : 'secondary'}>
          {t(`mcp.status.${server.status}`)}
        </Badge>
        <Badge variant="outline">
          {server.config.command ? 'Stdio' : 'Streamable HTTP / SSE'}
        </Badge>
        {published && (
          <Badge
            variant={
              server.connectionStatus === 'error' ? 'destructive' : 'secondary'
            }
          >
            {t(`mcp.connection.${server.connectionStatus}`, {
              count: server.toolCount ?? 0,
            })}
          </Badge>
        )}
        {server.config.oauth && (
          <Badge variant={authorized ? 'secondary' : 'outline'}>
            {t(authorized ? 'mcp.oauth.authorized' : 'mcp.oauth.required')}
          </Badge>
        )}
      </div>
      {server.description && (
        <p
          className="line-clamp-3 text-sm leading-6 whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]"
          title={server.description}
        >
          {server.description}
        </p>
      )}
      {server.config.oauth && (
        <div className="relative z-10 flex w-fit items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={onAuthorize}
          >
            <LogIn />
            {t(authorized ? 'mcp.oauth.reauthorize' : 'mcp.oauth.authorize')}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            aria-label={t('mcp.oauth.disconnect')}
            title={t('mcp.oauth.disconnect')}
            onClick={onDisconnect}
          >
            <Unplug />
          </Button>
        </div>
      )}
    </ManagementCard>
  );
}
