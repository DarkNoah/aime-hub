import { useState } from 'react';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  Switch,
} from '@app/plugin-ui';
import type { MarketPositionMonitor } from '../../market-positions';
import type { PaperAccount } from '../../paper-trading';
import { monitorExecutionModel, monitorPaperEnabled } from '../../signal-types';
import { runVersionName } from '../../strategy-version';
import { MonitorAccountSelect } from './monitor-account-select';

export type ChangePaperTrading = (
  monitor: MarketPositionMonitor,
  enabled: boolean,
  accountId?: string,
) => Promise<boolean>;

export function MonitorPaperSwitch({
  pluginId,
  monitor,
  busy,
  onChange,
}: {
  pluginId: string;
  monitor: MarketPositionMonitor;
  busy: boolean;
  onChange: ChangePaperTrading;
}) {
  const [choosing, setChoosing] = useState(false);
  const [account, setAccount] = useState<PaperAccount>();
  const { config } = monitor;
  const enabled = monitorPaperEnabled(config);
  const points = monitorExecutionModel(config) === 'points';

  function chooseAccount() {
    setAccount(undefined);
    setChoosing(true);
  }
  async function enable() {
    if (account && (await onChange(monitor, true, account.id)))
      setChoosing(false);
  }

  return (
    <div className="space-y-1 text-xs">
      <Label className="flex items-center justify-between gap-3 text-xs">
        模拟交易
        <span className="flex shrink-0 items-center gap-2">
          <Badge variant={enabled ? 'secondary' : 'outline'}>
            {points ? '仅点数模拟' : enabled ? '已开启' : '已关闭'}
          </Badge>
          <Switch
            checked={enabled}
            disabled={busy || points}
            aria-label={`${monitor.strategy_name} ${runVersionName(monitor)} ${config.symbol} 模拟交易`}
            onCheckedChange={(checked) => {
              if (checked && !config.paper_account_id) chooseAccount();
              else void onChange(monitor, checked);
            }}
          />
        </span>
      </Label>
      {config.paper_account_name && (
        <div className="flex min-w-0 items-center justify-between gap-2 text-muted-foreground">
          <span className="truncate" title={config.paper_account_name}>
            账户 · {config.paper_account_name}
          </span>
          {!enabled && (
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0 text-xs"
              disabled={busy}
              onClick={chooseAccount}
            >
              更换账户
            </Button>
          )}
        </div>
      )}
      {choosing && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!busy) setChoosing(open);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>开启模拟交易</DialogTitle>
              <DialogDescription>
                {monitor.strategy_name} · {runVersionName(monitor)} ·{' '}
                {config.symbol}
                {config.paper_account_id && '。原账户的已有持仓需手动管理。'}
              </DialogDescription>
            </DialogHeader>
            <MonitorAccountSelect
              pluginId={pluginId}
              crypto={monitor.engine === 'binance'}
              required
              account={account}
              onChange={setAccount}
              disabled={busy}
            />
            <DialogFooter>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setChoosing(false)}
              >
                取消
              </Button>
              <Button disabled={busy || !account} onClick={() => void enable()}>
                开启模拟交易
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
