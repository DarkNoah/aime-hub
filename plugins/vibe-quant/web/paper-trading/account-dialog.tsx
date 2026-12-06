import { useState } from 'react';
import { toast } from 'sonner';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  PasswordInput,
  Label,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/plugin-ui';
import {
  defaultPaperSettings,
  defaultCryptoSettings,
  paperMaxLeverage,
  type PaperAccountType,
  type PaperAccount,
  type PaperAccountSettings,
  type PaperFeeRule,
  type DemoCredentials,
} from '../../paper-trading';

function FeeField({
  label,
  field,
  rule,
}: {
  label: string;
  field: string;
  rule: PaperFeeRule;
}) {
  const [mode, setMode] = useState<PaperFeeRule['mode']>(rule.mode);
  return (
    <div className="grid gap-2">
      <Label htmlFor={field}>{label}</Label>
      <div className="grid grid-cols-2 gap-2">
        <Select
          name={field + 'Mode'}
          value={mode}
          onValueChange={(value) => setMode(value as PaperFeeRule['mode'])}
        >
          <SelectTrigger aria-label={label + '计费方式'}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="fixed">固定金额（元/笔）</SelectItem>
            <SelectItem value="percent">成交额比例（%）</SelectItem>
          </SelectContent>
        </Select>
        <Input
          id={field}
          name={field}
          type="number"
          required
          min="0"
          step={mode === 'fixed' ? '0.01' : 'any'}
          max={mode === 'percent' ? 100 : undefined}
          defaultValue={rule.value}
        />
      </div>
    </div>
  );
}

export function AccountDialog({
  account,
  initialType,
  busy,
  onClose,
  onSave,
}: {
  account?: PaperAccount;
  initialType?: PaperAccountType;
  busy: boolean;
  onClose: () => void;
  onSave: (
    name: string,
    settings: PaperAccountSettings,
    credentials?: DemoCredentials,
  ) => void;
}) {
  const [type, setType] = useState<PaperAccountType>(
    account?.settings.accountType ?? initialType ?? 'domestic',
  );
  const crypto = type === 'crypto';
  const settings: PaperAccountSettings =
    account?.settings ??
    (crypto ? defaultCryptoSettings : defaultPaperSettings);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {account
              ? crypto
                ? 'Binance Demo 设置'
                : '编辑手续费和滑点'
              : '创建模拟交易账户'}
          </DialogTitle>
          <DialogDescription className="break-words">
            {account
              ? `「${account.name}」的新设置从下一笔成交开始生效。`
              : '手动下单、AI 下单和模拟策略共用本账户的资金与成交设置。'}
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            const form = new FormData(event.currentTarget);
            const fee = (field: string): PaperFeeRule => ({
              mode:
                crypto || form.get(field + 'Mode') === 'percent'
                  ? 'percent'
                  : 'fixed',
              value: Number(form.get(field)),
            });
            if (crypto) {
              const apiKey = String(form.get('apiKey') ?? '').trim(),
                apiSecret = String(form.get('apiSecret') ?? '').trim();
              if (!!apiKey !== !!apiSecret) {
                toast.error('请同时填写 Demo API Key 和 Secret');
                return;
              }
              onSave(
                account?.name ?? String(form.get('name')).trim(),
                {
                  ...defaultCryptoSettings,
                  leverage: Number(form.get('leverage')),
                },
                apiKey ? { apiKey, apiSecret } : undefined,
              );
              return;
            }
            onSave(account?.name ?? String(form.get('name')).trim(), {
              initialCapital:
                account?.settings.initialCapital ??
                Number(form.get('initialCapital')),
              entryFee: fee('entryFee'),
              exitFee: fee('exitFee'),
              slippageTicks: Number(form.get('slippageTicks')),
            });
          }}
        >
          <ScrollArea
            viewportProps={{ className: 'max-h-[calc(100dvh-14rem)]' }}
          >
            <fieldset disabled={busy} className="grid gap-4 p-1">
              {!account && (
                <>
                  <Label className="grid gap-2">
                    账户名称
                    <Input
                      name="name"
                      autoFocus
                      required
                      pattern=".*\S.*"
                      maxLength={80}
                      autoComplete="off"
                    />
                  </Label>
                  <div className="grid gap-2">
                    <Label htmlFor="paper-account-type">账户类型</Label>
                    <Select
                      value={type}
                      onValueChange={(value) =>
                        setType(value as PaperAccountType)
                      }
                    >
                      <SelectTrigger id="paper-account-type">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="domestic">
                          国内期权（含股票、期货）
                        </SelectItem>
                        <SelectItem value="crypto">
                          加密货币（Binance）
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {!crypto && (
                    <Label className="grid gap-2">
                      初始资金（元）
                      <Input
                        key={type}
                        name="initialCapital"
                        type="number"
                        required
                        min="0.01"
                        step="0.01"
                        defaultValue={settings.initialCapital}
                      />
                    </Label>
                  )}
                </>
              )}
              {crypto ? (
                <>
                  <p className="text-xs text-muted-foreground">
                    在 Binance Demo Trading 的 API 管理中创建 HMAC
                    密钥并启用交易权限。余额、撮合和手续费由模拟交易所提供。
                    {account?.settings.execution === 'binance-demo' &&
                      '更换同一账户的密钥时请填写以下两项，留空保留现有连接。'}
                  </p>
                  <Label htmlFor="demo-api-key">Demo API Key</Label>
                  <PasswordInput
                    id="demo-api-key"
                    name="apiKey"
                    autoComplete="off"
                    required={account?.settings.execution !== 'binance-demo'}
                  />
                  <Label htmlFor="demo-api-secret">Demo API Secret</Label>
                  <PasswordInput
                    id="demo-api-secret"
                    name="apiSecret"
                    autoComplete="new-password"
                    required={account?.settings.execution !== 'binance-demo'}
                  />
                  <Label className="grid gap-2">
                    永续默认杠杆（倍）
                    <Input
                      name="leverage"
                      type="number"
                      min="1"
                      max={paperMaxLeverage}
                      step="1"
                      required
                      defaultValue={settings.leverage}
                    />
                  </Label>
                </>
              ) : (
                <>
                  <FeeField
                    label="开仓手续费"
                    field="entryFee"
                    rule={settings.entryFee}
                  />
                  <FeeField
                    label="平仓手续费"
                    field="exitFee"
                    rule={settings.exitFee}
                  />
                </>
              )}
              {!crypto && (
                <>
                  <Label className="grid gap-2">
                    滑点（最小跳动数）
                    <Input
                      name="slippageTicks"
                      type="number"
                      required
                      min="0"
                      step="1"
                      defaultValue={settings.slippageTicks}
                    />
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    每跳等于合约的最小价格变动。买入上调成交价，卖出下调成交价。
                  </p>
                </>
              )}
            </fieldset>
          </ScrollArea>
          <DialogFooter className="mt-4">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onClose}
            >
              取消
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? '保存中…' : account ? '保存设置' : '创建账户'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
