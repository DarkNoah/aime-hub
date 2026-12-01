import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { Settings2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChannelScope, ChannelConnection } from '@aime/shared/channels';
import { Badge } from '@/components/ui/badge';
import { ChannelTargetSummary } from '@/components/channels/target-summary';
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
import { apiErrorCode } from '@/lib/rpc';

export type ChannelFormProps<C extends ChannelConnection> = {
  scope: ChannelScope;
  saved: C | null;
  onSave: (connection: C) => void;
  onRemove: () => void;
  pending: boolean;
  setPending: (value: boolean) => void;
};

export function ChannelCard<C extends ChannelConnection>({
  scope: { projectId, pluginId },
  name,
  description,
  dialogDescription,
  icon,
  load,
  Form,
  needsLogin,
}: {
  scope: ChannelScope;
  name: string;
  description: string;
  dialogDescription: string;
  icon: ReactNode;
  load: (
    input: { scope: ChannelScope },
    options: { signal: AbortSignal },
  ) => Promise<C | null>;
  Form: ComponentType<ChannelFormProps<C>>;
  needsLogin?: (connection: C) => boolean;
}) {
  const { t } = useTranslation();
  const [connection, setConnection] = useState<C | null>();
  const [error, setError] = useState<'errors.generic' | 'errors.forbidden'>();
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void load({ scope: { projectId, pluginId } }, { signal: controller.signal })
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
  }, [projectId, pluginId, attempt, load]);

  const status =
    connection === undefined
      ? 'chat.loading'
      : !connection
        ? 'channels.unconfigured'
        : needsLogin?.(connection)
          ? 'channels.weixinReconnect'
          : connection.enabled
            ? 'channels.enabled'
            : 'channels.disabled';
  const configure = t('channels.configure', { name });
  return (
    <Card className="min-w-0 gap-5 py-5">
      <CardContent className="space-y-4 px-5">
        <div className="flex items-center justify-between gap-3">
          {icon}
          {!error && (
            <Badge
              variant={status === 'channels.enabled' ? 'default' : 'outline'}
            >
              {t(status)}
            </Badge>
          )}
        </div>
        <div className="space-y-1.5">
          <h2 className="text-lg leading-tight font-semibold">{name}</h2>
          <CardDescription>{description}</CardDescription>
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
            {connection && <ChannelTargetSummary target={connection.target} />}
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
                    <DialogDescription>{dialogDescription}</DialogDescription>
                  </DialogHeader>
                  <Form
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
