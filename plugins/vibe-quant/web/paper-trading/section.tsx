import { useEffect, useRef, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import {
  Button,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from '@app/plugin-ui';
import { Plus } from 'lucide-react';
import { toast } from 'sonner';
import type {
  PaperFill,
  DemoCredentials,
  PaperAccount,
  PaperAccountSettings,
} from '../../paper-trading';
import type { Engine } from '../../shared';
import type { PaperOrderTarget } from './order-ticket';
import { AccountDialog } from './account-dialog';
import { AccountActions, type RemainingAccounts } from './account-actions';
import { TradingPanel } from './trading-panel';

interface AccountList extends RemainingAccounts {
  owner: string;
}
const preferenceKey = (plugin: string, owner: string) =>
  plugin + ':paper-trading:group:' + owner;
const markerKey = (plugin: string, owner: string) =>
  plugin + ':paper-trading:chart-markers:' + owner;
export function PaperTradingSection({
  pluginId,
  engine,
  ticket,
  marketSymbol,
  onTicketChange,
  onChartFillsChange,
  busy,
  onBusy,
}: {
  pluginId: string;
  engine?: Engine;
  ticket: PaperOrderTarget | null;
  marketSymbol: string;
  onTicketChange: (target: PaperOrderTarget | null) => void;
  onChartFillsChange: (fills: PaperFill[] | undefined) => void;
  busy: boolean;
  onBusy: (value: boolean) => void;
}) {
  const [list, setList] = useState<AccountList>();
  const [selected, setSelected] = useState('');
  const [showMarkers, setShowMarkers] = useState(false);
  const [form, setForm] = useState<'create' | 'edit'>();
  const [ledgerVersion, setLedgerVersion] = useState(0);
  const account = list?.groups.find((item) => item.id === selected);
  const header = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ticket && !selected)
      header.current?.scrollIntoView({ block: 'nearest' });
  }, [ticket, selected]);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    void pluginRequest<AccountList>(pluginId, '/paper-trading/groups', {
      signal: controller.signal,
    })
      .then(async (data) => {
        if (controller.signal.aborted) return;
        let stored: string | null = null;
        let markers = false;
        try {
          stored = localStorage.getItem(preferenceKey(pluginId, data.owner));
          markers =
            localStorage.getItem(markerKey(pluginId, data.owner)) === 'true';
        } catch {
          /* Private storage may be unavailable. */
        }
        let current = data.selectedGroupId;
        if (!current && stored && data.groups.some((g) => g.id === stored)) {
          const saved = await pluginRequest<{ id: string }>(
            pluginId,
            '/paper-trading/groups/' + stored + '/selection?initial=true',
            {
              method: 'PUT',
              signal: controller.signal,
            },
          );
          if (controller.signal.aborted) return;
          current = saved.id;
        }
        if (stored) {
          try {
            localStorage.removeItem(preferenceKey(pluginId, data.owner));
          } catch {
            /* The server selection takes precedence on the next load. */
          }
        }
        setShowMarkers(markers);
        setSelected(current ?? data.groups[0]?.id ?? '');
        setList(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [pluginId, retry]);
  function applySelection(id: string) {
    if (ticket?.entryId) onTicketChange(null);
    setSelected(id);
    setForm(undefined);
  }
  function removeAccount(remaining?: RemainingAccounts) {
    if (!list || !account) return;
    const groups =
      remaining?.groups ?? list.groups.filter((g) => g.id !== account.id);
    const selectedGroupId = remaining?.selectedGroupId ?? null;
    setList({ ...list, groups, selectedGroupId });
    setSelected(selectedGroupId ?? groups[0]?.id ?? '');
    setForm(undefined);
    onTicketChange(null);
    try {
      localStorage.removeItem(preferenceKey(pluginId, list.owner));
    } catch {
      /* The server also resolves the default account. */
    }
    if (!remaining) setRetry((r) => r + 1);
  }
  async function select(id: string) {
    if (busy || id === selected) return;
    onBusy(true);
    try {
      const saved = await pluginRequest<{ id: string }>(
        pluginId,
        '/paper-trading/groups/' + id + '/selection',
        { method: 'PUT' },
      );
      applySelection(saved.id);
    } catch {
      toast.error('切换模拟交易账户失败');
    } finally {
      onBusy(false);
    }
  }
  async function saveAccount(
    name: string,
    settings: PaperAccountSettings,
    credentials?: DemoCredentials,
  ) {
    if (!form || !name || busy || !list) return;
    onBusy(true);
    try {
      if (form === 'edit') {
        if (!account) return;
        const { entryFee, exitFee, slippageTicks, leverage, perpetualFeePct } =
          settings;
        const updated = await pluginRequest<PaperAccount>(
          pluginId,
          '/paper-trading/groups/' + account.id,
          {
            method: 'PATCH',
            body: JSON.stringify(
              settings.accountType === 'crypto'
                ? { leverage, credentials }
                : {
                    entryFee,
                    exitFee,
                    slippageTicks,
                    leverage,
                    perpetualFeePct,
                  },
            ),
          },
        );
        setList(
          (current) =>
            current && {
              ...current,
              groups: current.groups.map((item) =>
                item.id === updated.id ? updated : item,
              ),
            },
        );
        setForm(undefined);
        toast.success('已保存交易设置');
        return;
      }
      const created = await pluginRequest<PaperAccount>(
        pluginId,
        '/paper-trading/groups',
        {
          method: 'POST',
          body: JSON.stringify({
            name,
            settings:
              settings.accountType === 'crypto'
                ? { accountType: 'crypto', leverage: settings.leverage }
                : settings,
            credentials,
          }),
        },
      );
      setList(
        (current) =>
          current && { ...current, groups: [...current.groups, created] },
      );
      applySelection(created.id);
      toast.success('已创建交易账户');
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : '';
      if (code === 'PAPER_GROUP_MISSING') {
        removeAccount();
        toast.error('交易账户已不存在');
      } else if (code.startsWith('DEMO_')) {
        toast.error(
          (
            {
              DEMO_ACCOUNT_REQUIRED: '请填写 Binance Demo API 密钥',
              DEMO_REGION_UNAVAILABLE:
                'Binance Demo 对当前服务所在地区返回了访问限制',
              DEMO_CLOCK_UNSYNCED:
                'Binance Demo 拒绝了签名时间，请检查服务器时钟',
              DEMO_CONNECTION_UNAVAILABLE: '服务暂时无法连接 Binance Demo',
              DEMO_KEY_VALIDATION_FAILED:
                '无法验证 Binance Demo 密钥，请检查网络、密钥及权限',
              DEMO_ACCOUNT_ALREADY_BOUND: '该 Binance Demo 账户已有绑定',
              DEMO_ACCOUNT_MISMATCH: '请使用原 Binance Demo 账户的密钥',
              DEMO_LEGACY_HISTORY:
                '此账户含本地历史记录，请新建账户绑定 Binance Demo',
            } as Record<string, string>
          )[code] ?? 'Binance Demo 连接失败',
        );
      } else if (code === 'PAPER_GROUP_NAME_EXISTS') {
        toast.error('已有同名账户');
      } else {
        toast.error(form === 'edit' ? '保存交易设置失败' : '创建交易账户失败');
      }
    } finally {
      onBusy(false);
    }
  }
  return (
    <section
      id="market-paper-trading"
      aria-labelledby="market-paper-title"
      className="@container/paper min-w-0 rounded-xl border bg-card"
    >
      <div
        ref={header}
        className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2"
      >
        <h2 id="market-paper-title" className="text-sm font-semibold">
          模拟交易记录
        </h2>
        {list && (
          <div className="flex flex-wrap items-center gap-2">
            {!!list.groups.length && (
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-2">
                  <Switch
                    id="paper-chart-markers"
                    checked={showMarkers}
                    onCheckedChange={(visible) => {
                      setShowMarkers(visible);
                      try {
                        localStorage.setItem(
                          markerKey(pluginId, list.owner),
                          String(visible),
                        );
                      } catch {
                        toast.error(
                          '浏览器未能保存点位显示设置，本次选择仅在当前页面生效',
                        );
                      }
                    }}
                  />
                  <Label htmlFor="paper-chart-markers">
                    在 K 线显示开仓 / 平仓点位
                  </Label>
                </div>
                <Label htmlFor="paper-account">交易账户</Label>
                <Select value={selected} onValueChange={select} disabled={busy}>
                  <SelectTrigger
                    id="paper-account"
                    className="min-w-32 max-w-60"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {list.groups.map((g) => (
                      <SelectItem key={g.id} value={g.id}>
                        {g.name}
                        {g.settings.accountType === 'crypto'
                          ? ' · 加密货币'
                          : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {account && (
                  <AccountActions
                    key={account.id}
                    account={account}
                    pluginId={pluginId}
                    busy={busy}
                    onBusy={onBusy}
                    onEdit={() => setForm('edit')}
                    onCleared={() => {
                      onTicketChange(null);
                      setLedgerVersion((version) => version + 1);
                    }}
                    onDeleted={removeAccount}
                  />
                )}
              </div>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setForm('create')}
            >
              <Plus className="size-4" /> 创建账户
            </Button>
          </div>
        )}
      </div>
      <div className="space-y-3 p-3 sm:p-4">
        {error ? (
          <div role="alert">
            读取交易账户失败{' '}
            <Button
              size="sm"
              variant="outline"
              onClick={() => setRetry((r) => r + 1)}
            >
              重试
            </Button>
          </div>
        ) : !list ? (
          <p role="status">正在读取交易账户…</p>
        ) : (
          <>
            {(form === 'create' || (form === 'edit' && account)) && (
              <AccountDialog
                account={form === 'edit' ? account : undefined}
                initialType={
                  form === 'create' &&
                  (ticket?.symbol || marketSymbol).startsWith('BINANCE.')
                    ? 'crypto'
                    : 'domestic'
                }
                busy={busy}
                onClose={() => setForm(undefined)}
                onSave={saveAccount}
              />
            )}
            {!account && (
              <p className="text-sm text-muted-foreground">
                创建第一个模拟交易账户后，即可下单并查看持仓。
              </p>
            )}
            {account && (
              <TradingPanel
                key={selected + ':' + engine + ':' + ledgerVersion}
                pluginId={pluginId}
                account={account}
                engine={
                  account.settings.accountType === 'crypto' ? 'binance' : engine
                }
                target={ticket}
                onTargetChange={onTicketChange}
                busy={busy}
                marketSymbol={marketSymbol}
                onBusy={onBusy}
                showMarkers={showMarkers}
                onChartFillsChange={onChartFillsChange}
              />
            )}
          </>
        )}
      </div>
    </section>
  );
}
