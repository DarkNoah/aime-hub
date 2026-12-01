import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QRCodeSVG } from 'qrcode.react';
import { toast } from 'sonner';
import type { ChannelScope } from '@aime/shared/channels';
import { Button } from '@/components/ui/button';
import { PasswordInput } from '@/components/password-input';
import { api, apiErrorCode } from '@/lib/rpc';

export function WeixinLogin({
  scope,
  onBound,
  hasAccount,
}: {
  scope: ChannelScope;
  onBound: (accountId: string, binding: string) => void;
  hasAccount: boolean;
}) {
  const { t } = useTranslation();
  const request = useRef<AbortController | null>(null);
  const [qr, setQr] = useState('');
  const [ticket, setTicket] = useState('');
  const [pin, setPin] = useState('');
  const [stage, setStage] = useState<
    'ready' | 'loading' | 'waiting' | 'scanned' | 'pin' | 'expired'
  >('ready');
  useEffect(() => () => request.current?.abort(), []);
  async function connect(resume: boolean) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setStage('loading');
    try {
      let next = ticket;
      let code = resume ? pin.trim() : undefined;
      setPin('');
      if (!resume) {
        setQr('');
        const login = await api.channels.startWeixinLogin(
          { scope },
          { signal },
        );
        if (signal.aborted) return;
        setQr(login.qr);
        next = login.ticket;
        setStage('waiting');
      }
      while (!signal.aborted) {
        const result = await api.channels.checkWeixinLogin(
          { scope, ticket: next, pin: code },
          { signal },
        );
        if (signal.aborted) return;
        code = undefined;
        if (result.status === 'confirmed') {
          setQr('');
          setStage('ready');
          onBound(result.accountId, result.binding);
          return;
        }
        setStage(result.status);
        if (result.status === 'expired') {
          setQr('');
          return;
        }
        next = result.ticket;
        if (result.status === 'pin') {
          setTicket(next);
          return;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
      }
    } catch (error) {
      if (signal.aborted) return;
      setQr('');
      setStage(
        apiErrorCode(error) === 'WEIXIN_LOGIN_EXPIRED' ? 'expired' : 'ready',
      );
      toast.error(t('channels.weixinLoginFailed'));
    }
  }
  return (
    <div className="space-y-3">
      {qr && (
        <div className="mx-auto w-fit rounded-lg border bg-white p-3">
          <QRCodeSVG
            value={qr}
            size={172}
            marginSize={3}
            title={t('channels.weixinScan')}
          />
        </div>
      )}
      {(stage === 'waiting' || stage === 'scanned' || stage === 'expired') && (
        <p role="status" className="text-sm text-muted-foreground">
          {t(
            stage === 'expired'
              ? 'channels.weixinExpired'
              : stage === 'scanned'
                ? 'channels.weixinScanned'
                : 'channels.weixinScan',
          )}
        </p>
      )}
      {stage === 'pin' ? (
        <div className="flex items-center gap-2">
          <PasswordInput
            aria-label={t('channels.weixinPin')}
            placeholder={t('channels.weixinPin')}
            value={pin}
            autoComplete="one-time-code"
            inputMode="numeric"
            onChange={(e) => setPin(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              if (pin.trim()) void connect(true);
            }}
          />
          <Button
            type="button"
            variant="outline"
            disabled={!pin.trim()}
            onClick={() => void connect(true)}
          >
            {t('channels.weixinConfirm')}
          </Button>
        </div>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={stage === 'loading' || !!qr}
          onClick={() => void connect(false)}
        >
          {t(hasAccount ? 'channels.weixinReconnect' : 'channels.weixinBind')}
        </Button>
      )}
    </div>
  );
}
