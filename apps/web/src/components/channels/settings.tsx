import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Cable } from 'lucide-react';
import { toast } from 'sonner';
import {
  telegramSettingsSchema,
  type ChannelScope,
  type TelegramConnection,
} from '@aime/shared/channels';
import { api, apiErrorCode } from '@/lib/rpc';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/password-input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';

export function ChannelSettings({
  projectId,
  pluginId,
  compact,
}: ChannelScope & { compact?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant={compact ? 'ghost' : 'outline'}
          size={compact ? 'icon-sm' : 'default'}
          aria-label={t('channels.heading')}
          title={t('channels.heading')}
        >
          <Cable />
          {!compact && t('channels.heading')}
        </Button>
      </DialogTrigger>
      {open && (
        <DialogContent className="flex max-h-[90dvh] flex-col">
          <DialogHeader>
            <DialogTitle>{t('channels.heading')}</DialogTitle>
            <DialogDescription>{t('channels.description')}</DialogDescription>
          </DialogHeader>
          <ChannelEditor
            key={JSON.stringify([projectId, pluginId])}
            projectId={projectId}
            pluginId={pluginId}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

const channelErrors: Record<
  string,
  | 'channels.tokenError'
  | 'channels.botConflict'
  | 'channels.registerError'
  | 'errors.forbidden'
> = {
  TELEGRAM_TOKEN_UNVERIFIED: 'channels.tokenError',
  CONFLICT: 'channels.botConflict',
  BAD_GATEWAY: 'channels.registerError',
  FORBIDDEN: 'errors.forbidden',
};

type ThreadOption = { id: string; title: string };

function ChannelEditor({ projectId, pluginId }: ChannelScope) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState<{
    connection: TelegramConnection | null;
    threads: ThreadOption[];
  }>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const input = { scope: { projectId, pluginId } };
    void Promise.all([
      api.channels.get(input, options),
      api.channels.threads(input, options),
    ])
      .then(([connection, threads]) => {
        if (!controller.signal.aborted) setLoaded({ connection, threads });
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [projectId, pluginId, retry]);
  if (error)
    return (
      <div role="alert">
        {t('errors.generic')}{' '}
        <Button
          variant="outline"
          onClick={() => {
            setError(false);
            setRetry((n) => n + 1);
          }}
        >
          {t('chat.retry')}
        </Button>
      </div>
    );
  if (!loaded) return <p role="status">{t('chat.loading')}</p>;
  return (
    <TelegramForm
      scope={{ projectId, pluginId }}
      initial={loaded.connection}
      threads={loaded.threads}
    />
  );
}

function TelegramForm({
  scope,
  initial,
  threads,
}: {
  scope: ChannelScope;
  initial: TelegramConnection | null;
  threads: ThreadOption[];
}) {
  const { t } = useTranslation();
  const id = useId();
  const [saved, setSaved] = useState(initial);
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [token, setToken] = useState('');
  const [senders, setSenders] = useState(initial?.senderIds.join(', ') ?? '');
  const [target, setTarget] = useState<'room' | 'thread'>(
    initial?.target.type ?? 'room',
  );
  const [threadId, setThreadId] = useState(
    initial?.target.type === 'thread' ? (initial.target.threadId ?? '') : '',
  );
  const [pending, setPending] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const data = telegramSettingsSchema.safeParse({
    enabled,
    botToken: token.trim() || undefined,
    senderIds: senders
      .trim()
      .split(/[\s,，]+/)
      .filter(Boolean),
    target:
      target === 'room'
        ? { type: 'room' }
        : { type: 'thread', threadId: threadId || undefined },
  });
  const dirty =
    !saved ||
    !!token.trim() ||
    enabled !== saved.enabled ||
    saved.senderIds.join(',') !==
      (data.success ? data.data.senderIds.join(',') : '') ||
    target !== saved.target.type ||
    (target === 'thread' &&
      (saved.target.type !== 'thread' ||
        threadId !== (saved.target.threadId ?? '')));
  const secureOrigin = window.location.protocol === 'https:';
  async function perform(action: () => Promise<void>) {
    setPending(true);
    try {
      await action();
    } catch (error) {
      const code = apiErrorCode(error) ?? '';
      toast.error(t(channelErrors[code] ?? 'errors.generic'));
    } finally {
      setPending(false);
    }
  }
  return (
    <ScrollArea className="min-h-0">
      <form
        className="space-y-4 px-1 pb-1"
        onSubmit={(event) => {
          event.preventDefault();
          if (!data.success || (!saved && !token.trim())) {
            toast.error(t('channels.invalid'));
            return;
          }
          void perform(async () => {
            const value = await api.channels.saveTelegram({
              scope,
              data: data.data,
            });
            setSaved(value);
            setSenders(value.senderIds.join(', '));
            setThreadId(
              value.target.type === 'thread'
                ? (value.target.threadId ?? '')
                : '',
            );
            setToken('');
            setConfirmRemove(false);
            toast.success(t('channels.saved'));
          });
        }}
      >
        <fieldset disabled={pending} className="space-y-4">
          <div className="flex items-center gap-2">
            <span className="font-semibold">Telegram</span>
            <Badge variant="secondary">
              {t(
                !saved
                  ? 'channels.unconfigured'
                  : saved.enabled
                    ? 'channels.enabled'
                    : 'channels.disabled',
              )}
            </Badge>
            <Switch
              className="ml-auto"
              checked={enabled}
              onCheckedChange={setEnabled}
              aria-label={t('channels.enable')}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={id + '-token'}>Bot token</Label>
            <PasswordInput
              id={id + '-token'}
              autoComplete="new-password"
              value={token}
              required={!saved}
              placeholder={saved ? t('channels.keepToken') : 'BotFather'}
              onChange={(e) => setToken(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={id + '-senders'}>{t('channels.senders')}</Label>
            <Input
              id={id + '-senders'}
              required
              value={senders}
              placeholder="123456789"
              onChange={(e) => setSenders(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {t('channels.sendersHint')}
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={id + '-target'}>{t('channels.target')}</Label>
            <Select
              value={target}
              onValueChange={(v) => setTarget(v as 'room' | 'thread')}
              disabled={pending}
            >
              <SelectTrigger id={id + '-target'} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="room">{t('channels.room')}</SelectItem>
                <SelectItem value="thread">{t('channels.thread')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {target === 'thread' && (
            <div className="space-y-1.5">
              <Label htmlFor={id + '-thread'}>{t('channels.thread')}</Label>
              <Select
                value={threadId || 'auto'}
                onValueChange={(v) => setThreadId(v === 'auto' ? '' : v)}
                disabled={pending}
              >
                <SelectTrigger id={id + '-thread'} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">
                    {t('channels.autoThread')}
                  </SelectItem>
                  {threadId &&
                    !threads.some((item) => item.id === threadId) && (
                      <SelectItem value={threadId} disabled>
                        {threadId}
                      </SelectItem>
                    )}
                  {threads.map((item) => (
                    <SelectItem value={item.id} key={item.id}>
                      {item.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {saved && (
            <div className="space-y-1.5 rounded-md border p-3">
              <Label htmlFor={id + '-webhook'}>Webhook</Label>
              <Input
                id={id + '-webhook'}
                readOnly
                value={window.location.origin + saved.webhookPath}
              />
              <p className="text-xs text-muted-foreground">
                {t('channels.registerHint')}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={dirty || !secureOrigin || pending}
                onClick={() =>
                  void perform(async () => {
                    await api.channels.registerTelegram({ scope });
                    toast.success(t('channels.registered'));
                  })
                }
              >
                {t('channels.register')}
              </Button>
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            {saved && (
              <Button
                type="button"
                variant={confirmRemove ? 'destructive' : 'ghost'}
                className="mr-auto"
                onClick={() => {
                  if (!confirmRemove) {
                    setConfirmRemove(true);
                    return;
                  }
                  void perform(async () => {
                    await api.channels.removeTelegram({ scope });
                    setSaved(null);
                    setEnabled(true);
                    setToken('');
                    setSenders('');
                    setTarget('room');
                    setThreadId('');
                    setConfirmRemove(false);
                    toast.success(t('channels.removed'));
                  });
                }}
              >
                {t(
                  confirmRemove ? 'channels.confirmRemove' : 'channels.remove',
                )}
              </Button>
            )}
            <Button type="submit" disabled={!dirty || pending}>
              {t('users.save')}
            </Button>
          </div>
        </fieldset>
      </form>
    </ScrollArea>
  );
}
