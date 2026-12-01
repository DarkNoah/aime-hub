import { useEffect, useState } from 'react';
import { MessageSquare, MessagesSquare, Send, Settings2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChannelScope, TelegramConnection } from '@aime/shared/channels';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
} from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { api, apiErrorCode } from '@/lib/rpc';
import { TelegramForm } from './telegram-form';

export function TelegramCard({ projectId, pluginId }: ChannelScope) {
  const { t } = useTranslation();
  const [connection, setConnection] = useState<TelegramConnection | null>();
  const [error, setError] = useState<'errors.generic' | 'errors.forbidden'>();
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void api.channels
      .get({ scope: { projectId, pluginId } }, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setConnection(result);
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

  const thread = connection?.target.type === 'thread';
  const TargetIcon = thread ? MessageSquare : MessagesSquare;
  const status =
    connection === undefined
      ? 'chat.loading'
      : !connection
        ? 'channels.unconfigured'
        : connection.enabled
          ? 'channels.enabled'
          : 'channels.disabled';
  const configure = t('channels.configure', { name: 'Telegram' });
  return (
    <Card className="min-w-0 gap-5 py-5">
      <CardContent className="space-y-4 px-5">
        <div className="flex items-center justify-between gap-3">
          <span
            aria-hidden
            className="flex size-10 items-center justify-center rounded-xl bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300"
          >
            <Send className="size-5" />
          </span>
          {!error && (
            <Badge variant={connection?.enabled ? 'default' : 'outline'}>
              {t(status)}
            </Badge>
          )}
        </div>
        <div className="space-y-1.5">
          <h2 className="text-lg leading-tight font-semibold">Telegram</h2>
          <CardDescription>{t('channels.telegramDescription')}</CardDescription>
        </div>
      </CardContent>
      <CardFooter className="mt-auto flex-wrap justify-between gap-3 border-t px-5 pt-4">
        {error ? (
          <div
            role="alert"
            className="flex w-full flex-wrap items-center justify-between gap-2 text-sm"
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
        ) : (
          <>
            {connection && (
              <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                <TargetIcon aria-hidden className="size-3.5 shrink-0" />
                <span>
                  <span className="sr-only">{t('channels.target')} </span>
                  {t(thread ? 'channels.thread' : 'channels.room')}
                </span>
              </div>
            )}
            <Dialog open={open} onOpenChange={setOpen}>
              <DialogTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="ml-auto"
                  disabled={connection === undefined || pending}
                >
                  <Settings2 />
                  {configure}
                </Button>
              </DialogTrigger>
              {open && connection !== undefined && (
                <DialogContent className="flex max-h-[90dvh] flex-col">
                  <DialogHeader>
                    <DialogTitle>{configure}</DialogTitle>
                    <DialogDescription>
                      {t('channels.description')}
                    </DialogDescription>
                  </DialogHeader>
                  <TelegramForm
                    scope={{ projectId, pluginId }}
                    saved={connection}
                    onSave={setConnection}
                    onRemove={() => {
                      setConnection(null);
                      setOpen(false);
                    }}
                    pending={pending}
                    setPending={setPending}
                  />
                </DialogContent>
              )}
            </Dialog>
          </>
        )}
      </CardFooter>
    </Card>
  );
}
