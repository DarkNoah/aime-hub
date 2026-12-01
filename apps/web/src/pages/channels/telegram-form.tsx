import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  telegramSettingsSchema,
  type ChannelScope,
  type TelegramConnection,
} from '@aime/shared/channels';
import { api, apiErrorCode } from '@/lib/rpc';
import { Button } from '@/components/ui/button';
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

export function TelegramForm({
  scope,
  saved,
  onSave,
  onRemove,
  pending,
  setPending,
}: {
  scope: ChannelScope;
  saved: TelegramConnection | null;
  onSave: (connection: TelegramConnection) => void;
  onRemove: () => void;
  pending: boolean;
  setPending: (pending: boolean) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [enabled, setEnabled] = useState(saved?.enabled ?? true);
  const [token, setToken] = useState('');
  const [senders, setSenders] = useState(saved?.senderIds.join(', ') ?? '');
  const [target, setTarget] = useState<'room' | 'thread'>(
    saved?.target.type ?? 'room',
  );
  const [threadId, setThreadId] = useState(
    saved?.target.type === 'thread' ? (saved.target.threadId ?? '') : '',
  );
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
            onSave(value);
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
            <Label htmlFor={id + '-enabled'}>{t('channels.enable')}</Label>
            <Switch
              id={id + '-enabled'}
              className="ml-auto"
              checked={enabled}
              onCheckedChange={setEnabled}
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
            <ThreadSelect
              id={id + '-thread'}
              scope={scope}
              threadId={threadId}
              onChange={setThreadId}
              pending={pending}
            />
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
                    onRemove();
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

function ThreadSelect({
  id,
  scope: { projectId, pluginId },
  threadId,
  onChange,
  pending,
}: {
  id: string;
  scope: ChannelScope;
  threadId: string;
  onChange: (value: string) => void;
  pending: boolean;
}) {
  const { t } = useTranslation();
  const [threads, setThreads] = useState<ThreadOption[]>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api.channels
      .threads(
        { scope: { projectId, pluginId } },
        { signal: controller.signal },
      )
      .then((result) => {
        if (!controller.signal.aborted) {
          setThreads(result);
          setError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [projectId, pluginId, attempt]);
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t('channels.thread')}</Label>
      <Select
        value={threadId || 'auto'}
        onValueChange={(v) => onChange(v === 'auto' ? '' : v)}
        disabled={pending}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="auto">{t('channels.autoThread')}</SelectItem>
          {threadId && !threads?.some((item) => item.id === threadId) && (
            <SelectItem value={threadId} disabled>
              {threadId}
            </SelectItem>
          )}
          {threads?.map((item) => (
            <SelectItem value={item.id} key={item.id}>
              {item.title}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
        >
          {t('channels.threadLoadError')}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t('chat.retry')}
          </Button>
        </div>
      )}
    </div>
  );
}
