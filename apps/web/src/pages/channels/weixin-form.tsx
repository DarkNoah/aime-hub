import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  defaultChannelTarget,
  sameChannelTarget,
  type ChannelTarget,
  type WeixinConnection,
} from '@aime/shared/channels';
import { api, apiErrorCode } from '@/lib/rpc';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ChannelTargetField } from '@/components/channels/target-field';
import type { ChannelFormProps } from './channel-card';
import { WeixinLogin } from './weixin-login';
import { AdditionalPromptField } from './additional-prompt-field';

export function WeixinForm({
  scope,
  saved,
  onSave,
  onRemove,
  pending,
  setPending,
}: ChannelFormProps<WeixinConnection>) {
  const { t } = useTranslation();
  const id = useId();
  const [enabled, setEnabled] = useState(saved?.enabled ?? true);
  const [target, setTarget] = useState<ChannelTarget>(
    saved?.target ?? defaultChannelTarget,
  );
  const [binding, setBinding] = useState('');
  const [prompt, setPrompt] = useState(saved?.additionalPrompt ?? '');
  const promptChanged = prompt.trim() !== (saved?.additionalPrompt ?? '');
  const [account, setAccount] = useState(saved?.accountId ?? '');
  const [confirm, setConfirm] = useState(false);
  const dirty =
    !!binding ||
    (!!saved &&
      (promptChanged ||
        enabled !== saved.enabled ||
        !sameChannelTarget(target, saved.target)));
  async function update(remove: boolean) {
    setPending(true);
    try {
      if (remove) {
        await api.channels.removeWeixin({ scope });
        onRemove();
        toast.success(t('channels.removed'));
        return;
      }
      const value =
        saved && !binding && !promptChanged && enabled === saved.enabled
          ? {
              ...saved,
              target: await api.channels.setTarget({
                scope,
                connectionId: saved.id,
                target,
              }),
            }
          : await api.channels.saveWeixin({
              scope,
              data: {
                binding: binding || undefined,
                enabled,
                target,
                additionalPrompt: prompt,
              },
            });
      setBinding('');
      setConfirm(false);
      setTarget(value.target);
      setPrompt(value.additionalPrompt ?? '');
      onSave(value);
      toast.success(t('channels.saved'));
    } catch (error) {
      const code = apiErrorCode(error);
      toast.error(
        t(
          code === 'CONFLICT'
            ? 'channels.botConflict'
            : code === 'WEIXIN_LOGIN_EXPIRED'
              ? 'channels.weixinExpired'
              : 'errors.generic',
        ),
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <ScrollArea className="min-h-0">
      <form
        className="px-1 pb-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty && !pending) void update(false);
        }}
      >
        <fieldset className="space-y-4" disabled={pending}>
          <div className="flex items-center justify-between">
            <Label htmlFor={id}>{t('channels.weixinEnable')}</Label>
            <Switch id={id} checked={enabled} onCheckedChange={setEnabled} />
          </div>
          {account && (
            <p className="break-all text-sm">
              {t('channels.weixinAccount', { account })}
            </p>
          )}
          <WeixinLogin
            scope={scope}
            hasAccount={!!account}
            onBound={(accountId, value) => {
              setAccount(accountId);
              setBinding(value);
            }}
          />
          <ChannelTargetField
            scope={scope}
            value={target}
            onChange={setTarget}
            disabled={pending}
          />
          {target.type === 'room' && (
            <AdditionalPromptField value={prompt} onChange={setPrompt} />
          )}
          <div className="flex justify-end gap-2">
            {saved && (
              <Button
                type="button"
                variant={confirm ? 'destructive' : 'ghost'}
                className="mr-auto"
                onClick={() => (confirm ? void update(true) : setConfirm(true))}
              >
                {t(confirm ? 'channels.confirmRemove' : 'channels.remove')}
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
