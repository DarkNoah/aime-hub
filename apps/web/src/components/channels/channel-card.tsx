import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChannelScope, ChannelConnection } from '@aime/shared/channels';
import { Badge } from '@/components/ui/badge';
import { ChannelTargetSummary } from '@/components/channels/target-summary';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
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
  hint,
  icon,
  load,
  Form,
  needsLogin,
}: {
  scope: ChannelScope;
  name: string;
  description: string;
  hint: string;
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
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <Card className="min-w-0 gap-0 py-0">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            aria-label={configure}
            disabled={connection === undefined || pending}
            className="group flex w-full items-center gap-3 rounded-xl p-3 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
          >
            {icon}
            <span className="min-w-0 flex-1 font-semibold">{name}</span>
            {!error && (
              <Badge
                variant={status === 'channels.enabled' ? 'default' : 'outline'}
              >
                {t(status)}
              </Badge>
            )}
            <ChevronDown
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
            />
          </button>
        </CollapsibleTrigger>
        <div className="space-y-1 px-3 pb-3 text-sm text-muted-foreground">
          <p>{description}</p>
          {connection && <ChannelTargetSummary target={connection.target} />}
        </div>
        {error && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 border-t p-3 text-sm"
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
        )}
        <CollapsibleContent>
          {open && connection !== undefined && (
            <div className="space-y-3 border-t p-3">
              <p className="text-sm text-muted-foreground">{hint}</p>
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
            </div>
          )}
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}
