import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Pencil, Plus, Webhook } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChannelScope, WebhookConnection } from '@aime/shared/channels';
import { ChannelTargetSummary } from '@/components/channels/target-summary';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription } from '@/components/ui/card';
import { api, apiErrorCode } from '@/lib/rpc';
import { WebhookForm } from './webhook-form';

export function WebhookConnections({ scope }: { scope: ChannelScope }) {
  const { t } = useTranslation();
  const { projectId, pluginId } = scope;
  const [connections, setConnections] = useState<WebhookConnection[]>();
  const [error, setError] = useState<'errors.generic' | 'errors.forbidden'>();
  const [attempt, setAttempt] = useState(0);
  const [editor, setEditor] = useState<WebhookConnection | 'new'>();
  const [pending, setPending] = useState(false);

  const addButton = useRef<HTMLButtonElement>(null);
  const editButton = useRef<HTMLButtonElement | null>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const [lastEditedId, setLastEditedId] = useState<string>();
  const editing = editor !== undefined;
  useEffect(() => {
    if (editing) backButton.current?.focus();
  }, [editing]);

  function closeEditor() {
    setEditor(undefined);
    requestAnimationFrame(() =>
      (editButton.current ?? addButton.current)?.focus(),
    );
  }

  useEffect(() => {
    const controller = new AbortController();
    void api.channels
      .listWebhooks(
        { scope: { projectId, pluginId } },
        { signal: controller.signal },
      )
      .then((items) => {
        if (!controller.signal.aborted) setConnections(items);
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          setError(
            apiErrorCode(cause) === 'FORBIDDEN'
              ? 'errors.forbidden'
              : 'errors.generic',
          );
      });
    return () => controller.abort();
  }, [projectId, pluginId, attempt]);

  if (editor !== undefined) {
    const title =
      editor === 'new'
        ? t('channels.createWebhook')
        : t('channels.editWebhook', { name: editor.name });
    return (
      <Card className="min-w-0 gap-3 p-3">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            ref={backButton}
            variant="ghost"
            size="icon-sm"
            aria-label={t('channels.backToWebhooks')}
            title={t('channels.backToWebhooks')}
            disabled={pending}
            onClick={closeEditor}
          >
            <ArrowLeft />
          </Button>
          <h3 className="min-w-0 break-all text-sm font-semibold">{title}</h3>
        </div>
        <CardDescription>{t('channels.webhookHint')}</CardDescription>
        <WebhookForm
          scope={scope}
          connections={connections ?? []}
          saved={editor === 'new' ? null : editor}
          pending={pending}
          setPending={setPending}
          onSave={(saved) => {
            setConnections((items) =>
              editor === 'new'
                ? [...(items ?? []), saved]
                : items?.map((item) => (item.id === saved.id ? saved : item)),
            );
            setEditor(saved);
          }}
          onRemove={() => {
            if (editor !== 'new')
              setConnections((items) =>
                items?.filter((item) => item.id !== editor.id),
              );
            closeEditor();
          }}
        />
      </Card>
    );
  }

  return (
    <Card className="min-w-0 gap-0 py-0">
      <CardContent className="flex flex-wrap items-center gap-3 p-3">
        <span
          aria-hidden
          className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300"
        >
          <Webhook className="size-5" />
        </span>
        <div className="min-w-32 flex-1 space-y-1">
          <h2 className="font-semibold">Webhook</h2>
          <CardDescription>{t('channels.webhookDescription')}</CardDescription>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!connections || pending}
          ref={addButton}
          onClick={() => {
            setLastEditedId(undefined);
            setEditor('new');
          }}
        >
          <Plus />
          {t('channels.createWebhook')}
        </Button>
      </CardContent>
      {error ? (
        <div
          role="alert"
          className="flex items-center justify-between border-t p-3 text-sm"
        >
          {t(error)}
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setError(undefined);
              setAttempt((n) => n + 1);
            }}
          >
            {t('chat.retry')}
          </Button>
        </div>
      ) : connections?.length ? (
        <ul className="divide-y border-t">
          {connections.map((connection) => (
            <li key={connection.id} className="flex items-center gap-3 p-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-all text-sm font-medium">
                    {connection.name}
                  </span>
                  <Badge variant={connection.enabled ? 'default' : 'outline'}>
                    {t(
                      connection.enabled
                        ? 'channels.enabled'
                        : 'channels.disabled',
                    )}
                  </Badge>
                </div>
                <ChannelTargetSummary target={connection.target} />
              </div>
              <Button
                variant="outline"
                size="sm"
                aria-label={t('channels.editWebhook', {
                  name: connection.name,
                })}
                ref={connection.id === lastEditedId ? editButton : undefined}
                onClick={() => {
                  setLastEditedId(connection.id);
                  setEditor(connection);
                }}
              >
                <Pencil />
                {t('channels.edit')}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="border-t p-3 text-sm text-muted-foreground">
          {t(connections ? 'channels.noWebhooks' : 'chat.loading')}
        </p>
      )}
    </Card>
  );
}
