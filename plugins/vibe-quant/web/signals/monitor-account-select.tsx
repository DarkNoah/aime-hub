import { useEffect, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import {
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/plugin-ui';
import { matchesPaperAccount, type PaperAccount } from '../../paper-trading';

export function MonitorAccountSelect({
  pluginId,
  crypto,
  points = false,
  account,
  onChange,
  disabled,
  required = false,
}: {
  pluginId: string;
  crypto: boolean;
  points?: boolean;
  account?: PaperAccount;
  onChange: (account?: PaperAccount) => void;
  disabled: boolean;
  required?: boolean;
}) {
  const [accounts, setAccounts] = useState<PaperAccount[]>();
  const [accountsFailed, setAccountsFailed] = useState(false);
  const eligibleAccounts = accounts?.filter((item) =>
    matchesPaperAccount(item, crypto),
  );
  useEffect(() => {
    const abort = new AbortController();
    void pluginRequest<{ groups: PaperAccount[] }>(
      pluginId,
      '/paper-trading/groups',
      {
        signal: abort.signal,
      },
    )
      .then(({ groups }) => {
        if (!abort.signal.aborted) setAccounts(groups);
      })
      .catch(() => {
        if (!abort.signal.aborted) setAccountsFailed(true);
      });
    return () => abort.abort();
  }, [pluginId]);

  function accountHint() {
    if (points) return '指数点数模拟无法下单，可开启智能选约或选择实际合约。';
    if (accountsFailed) return '模拟账户加载失败，请重新打开窗口。';
    if (!accounts) return '正在加载模拟账户…';
    if (!eligibleAccounts?.length)
      return crypto
        ? '请先在「模拟交易」中绑定 Binance Demo 账户。'
        : '请先在「模拟交易」中创建国内市场账户。';
    if (!required && !account) return '选择账户后，策略将自动进行模拟交易。';
    const execution = crypto
      ? '委托发送至 Binance Demo'
      : '按账户资金、手续费和滑点规则撮合';
    return `按策略实时成交数量自动开平仓，${execution}。历史回算不下单。`;
  }

  return (
    <div className="space-y-2">
      <Label className="grid gap-2">
        模拟交易账户{!required && '（可选）'}
        <Select
          value={points || !account ? (required ? '' : 'none') : account.id}
          disabled={disabled || points || !eligibleAccounts?.length}
          onValueChange={(value) =>
            onChange(eligibleAccounts?.find((item) => item.id === value))
          }
        >
          <SelectTrigger className="w-full" aria-label="模拟交易账户">
            <SelectValue placeholder="选择模拟交易账户" />
          </SelectTrigger>
          <SelectContent>
            {!required && <SelectItem value="none">不绑定账户</SelectItem>}
            {eligibleAccounts?.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Label>
      <p className="text-xs leading-5 text-muted-foreground">{accountHint()}</p>
    </div>
  );
}
