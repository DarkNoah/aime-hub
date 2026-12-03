import { useId, useState } from 'react';
import { Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { randomUUID } from '@aime/shared/uuid';
import {
  defaultChannelTarget,
  sameChannelTarget,
  webhookEndpointIdSchema,
  webhookPathPrefix,
  webhookSettingsSchema,
  type ChannelTarget,
  type WebhookConnection,
} from '@aime/shared/channels';
import { ChannelTargetField } from '@/components/channels/target-field';
import { PasswordInput } from '@/components/password-input';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useAuthSession } from '@/features/auth/session-context';
import { api, apiErrorCode } from '@/lib/rpc';
import { AdditionalPromptField } from './additional-prompt-field';
import type { ChannelFormProps } from './channel-card';

export function WebhookForm({
  scope,
  connections,
  saved,
  onSave,
  onRemove,
  pending,
  setPending,
}: ChannelFormProps<WebhookConnection> & { connections: WebhookConnection[] }) {
  const { t } = useTranslation();
  const { data: session } = useAuthSession();
  const id = useId();
  const [requestId] = useState(randomUUID);
  const [endpointId, setEndpointId] = useState(() => {
    if (scope.projectId) return `project-${scope.projectId}`;
    if (!scope.pluginId && session) return `user-${session.user.id}`;
    return requestId;
  });
  const [conflictingId, setConflictingId] = useState<string>();
  const [name, setName] = useState(saved?.name ?? '');
  const [enabled, setEnabled] = useState(saved?.enabled ?? true);
  const [target, setTarget] = useState<ChannelTarget>(
    saved?.target ?? defaultChannelTarget,
  );
  const [prompt, setPrompt] = useState(saved?.additionalPrompt ?? '');
  const [secret, setSecret] = useState(() =>
    saved
      ? ''
      : Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join(''),
  );
  const [savedSecret, setSavedSecret] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const path = webhookPathPrefix + endpointId;
  const url = window.location.origin + (saved?.webhookPath ?? path);
  let idError: string | undefined;
  if (!saved) {
    if (!webhookEndpointIdSchema.safeParse(endpointId).success)
      idError = t('channels.webhookInvalidId');
    else if (
      endpointId === conflictingId ||
      connections.some((item) => item.webhookPath === path)
    )
      idError = t('channels.webhookIdTaken');
  }
  const newSecret =
    secret.trim() && secret.trim() !== savedSecret ? secret.trim() : undefined;
  const dirty =
    !saved ||
    name.trim() !== saved.name ||
    !!newSecret ||
    enabled !== saved.enabled ||
    prompt.trim() !== (saved.additionalPrompt ?? '') ||
    !sameChannelTarget(target, saved.target);

  async function update(remove: boolean) {
    if (pending || (!remove && idError)) return;
    setPending(true);
    try {
      if (remove) {
        if (!saved) return;
        await api.channels.removeWebhook({ scope, connectionId: saved.id });
        onRemove();
        toast.success(t('channels.removed'));
        return;
      }
      const data = webhookSettingsSchema.safeParse({
        enabled,
        name,
        target,
        additionalPrompt: prompt,
        secret: newSecret,
      });
      if (!data.success || (!saved && !newSecret)) {
        toast.error(t('channels.webhookInvalidSecret'));
        return;
      }
      const value = saved
        ? await api.channels.saveWebhook({
            scope,
            connectionId: saved.id,
            data: data.data,
          })
        : await api.channels.createWebhook({
            scope,
            requestId,
            endpointId,
            data: data.data,
          });
      if (newSecret) {
        setSecret(newSecret);
        setSavedSecret(newSecret);
      }
      onSave(value);
      setName(value.name);
      setPrompt(value.additionalPrompt ?? '');
      setTarget(value.target);
      setConfirmRemove(false);
      toast.success(t('channels.saved'));
    } catch (error) {
      if (!saved && apiErrorCode(error) === 'CONFLICT') {
        setConflictingId(endpointId);
        toast.error(t('channels.webhookIdTaken'));
        return;
      }
      toast.error(
        t(
          apiErrorCode(error) === 'FORBIDDEN'
            ? 'errors.forbidden'
            : 'errors.generic',
        ),
      );
    } finally {
      setPending(false);
    }
  }
  const copyButton = (value: string, label: string) => (
    <Button
      type="button"
      variant="outline"
      size="icon"
      aria-label={label}
      title={label}
      disabled={!value}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          toast.success(t('groupChat.a2a.copied'));
        } catch {
          toast.error(t('chat.copyFailed'));
        }
      }}
    >
      <Copy />
    </Button>
  );
  return (
    <form
      aria-label={
        saved
          ? t('channels.editWebhook', { name: saved.name })
          : t('channels.createWebhook')
      }
      className="space-y-4 px-1 pb-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (dirty) void update(false);
      }}
    >
      <fieldset className="space-y-4" disabled={pending}>
        <div className="space-y-1.5">
          <Label htmlFor={id + '-name'}>{t('channels.webhookName')}</Label>
          <Input
            id={id + '-name'}
            value={name}
            maxLength={80}
            placeholder={t('channels.webhookNamePlaceholder')}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="flex items-center justify-between">
          <Label htmlFor={id + '-enabled'}>{t('channels.webhookEnable')}</Label>
          <Switch
            id={id + '-enabled'}
            checked={enabled}
            onCheckedChange={setEnabled}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={id + '-url'}>Webhook URL</Label>
          <div className="flex items-center gap-2">
            {saved ? (
              <Input id={id + '-url'} readOnly value={url} />
            ) : (
              <InputGroup className="h-auto min-w-0 flex-1 flex-wrap overflow-hidden">
                <InputGroupAddon
                  id={id + '-prefix'}
                  className="min-h-9 max-w-full justify-start bg-muted px-2 font-mono text-xs break-all select-text"
                >
                  {window.location.origin + webhookPathPrefix}
                </InputGroupAddon>
                <InputGroupInput
                  id={id + '-url'}
                  className="min-w-[min(100%,9rem)] font-mono"
                  aria-label={t('channels.webhookEndpointId')}
                  aria-describedby={
                    id + '-prefix' + (idError ? ' ' + id + '-url-error' : '')
                  }
                  aria-invalid={!!idError}
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  required
                  value={endpointId}
                  onChange={(event) => {
                    setEndpointId(event.target.value);
                    setConflictingId(undefined);
                  }}
                />
              </InputGroup>
            )}
            {copyButton(idError ? '' : url, t('channels.copyUrl'))}
          </div>
          {idError && (
            <p id={id + '-url-error'} className="text-xs text-destructive">
              {idError}
            </p>
          )}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={id + '-secret'}>{t('channels.webhookSecret')}</Label>
          <div className="flex items-center gap-2">
            <PasswordInput
              id={id + '-secret'}
              groupClassName="min-w-0 flex-1"
              autoComplete="new-password"
              required={!saved}
              value={secret}
              placeholder={saved ? t('channels.keepToken') : undefined}
              onChange={(event) => setSecret(event.target.value)}
            />
            {copyButton(secret, t('groupChat.a2a.copyKey'))}
          </div>
          <p className="text-xs text-muted-foreground">
            {t('channels.webhookSecretHint')}
          </p>
        </div>
        <ChannelTargetField
          scope={scope}
          value={target}
          onChange={setTarget}
          disabled={pending}
        />
        <AdditionalPromptField value={prompt} onChange={setPrompt} />
        <div className="flex justify-end gap-2">
          {saved && (
            <Button
              type="button"
              variant={confirmRemove ? 'destructive' : 'ghost'}
              className="mr-auto"
              onClick={() =>
                confirmRemove ? void update(true) : setConfirmRemove(true)
              }
            >
              {t(confirmRemove ? 'channels.confirmRemove' : 'channels.remove')}
            </Button>
          )}
          <Button type="submit" disabled={pending || !dirty || !!idError}>
            {t('users.save')}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
