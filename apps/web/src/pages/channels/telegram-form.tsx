import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  defaultChannelTarget,
  sameChannelTarget,
  telegramSettingsSchema,
  type ChannelTarget,
  type ChannelScope,
  type TelegramConnection,
} from '@aime/shared/channels';
import { api, apiErrorCode } from '@/lib/rpc';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/password-input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ChannelTargetField } from '@/components/channels/target-field';
import { Switch } from '@/components/ui/switch';
import { AdditionalPromptField } from './additional-prompt-field';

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
  const [prompt, setPrompt] = useState(saved?.additionalPrompt ?? '');
  const [senders, setSenders] = useState(saved?.senderIds.join(', ') ?? '');
  const [target, setTarget] = useState<ChannelTarget>(
    saved?.target ?? defaultChannelTarget,
  );
  const [confirmRemove, setConfirmRemove] = useState(false);
  const data = telegramSettingsSchema.safeParse({
    enabled,
    botToken: token.trim() || undefined,
    senderIds: senders
      .trim()
      .split(/[\s,，]+/)
      .filter(Boolean),
    target,
    additionalPrompt: prompt,
  });
  const settingsChanged =
    !saved ||
    !!token.trim() ||
    prompt.trim() !== (saved.additionalPrompt ?? '') ||
    enabled !== saved.enabled ||
    saved.senderIds.join(',') !==
      (data.success ? data.data.senderIds.join(',') : '');
  const dirty = settingsChanged || !sameChannelTarget(target, saved.target);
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
            const value = settingsChanged
              ? await api.channels.saveTelegram({ scope, data: data.data })
              : {
                  ...saved,
                  target: await api.channels.setTarget({
                    scope,
                    connectionId: saved.id,
                    target,
                  }),
                };
            onSave(value);
            setSenders(value.senderIds.join(', '));
            setTarget(value.target);
            setPrompt(value.additionalPrompt ?? '');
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
          <ChannelTargetField
            scope={scope}
            value={target}
            onChange={setTarget}
            disabled={pending}
          />
          {target.type === 'room' && (
            <AdditionalPromptField value={prompt} onChange={setPrompt} />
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
