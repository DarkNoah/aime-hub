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
  PaperAccount,
  PaperAccountSettings,
} from '../../paper-trading';
import type { Engine } from '../../shared';
import type { PaperOrderTarget } from './order-ticket';
import { AccountDialog } from './account-dialog';
import { TradingPanel } from './trading-panel';

interface AccountList {
  owner: string;
  groups: PaperAccount[];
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
  const [creating, setCreating] = useState(false);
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
      .then((data) => {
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
        setShowMarkers(markers);
        setSelected(
          data.groups.find((g) => g.id === stored)?.id ??
            data.groups[0]?.id ??
            '',
        );
        setList(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [pluginId, retry]);
  const owner = list?.owner;
  useEffect(() => {
    if (!owner || !selected) return;
    try {
      localStorage.setItem(preferenceKey(pluginId, owner), selected);
    } catch {
      /* The selection still applies when browser storage is unavailable. */
    }
  }, [pluginId, owner, selected]);
  function select(id: string) {
    if (ticket?.entryId) onTicketChange(null);
    setSelected(id);
    setCreating(false);
  }
  async function create(name: string, settings: PaperAccountSettings) {
    if (!name || busy || !list) return;
    onBusy(true);
    try {
      const created = await pluginRequest<PaperAccount>(
        pluginId,
        '/paper-trading/groups',
        { method: 'POST', body: JSON.stringify({ name, settings }) },
      );
      setList(
        (current) =>
          current && { ...current, groups: [...current.groups, created] },
      );
      select(created.id);
      toast.success('已创建交易账户');
    } catch (cause) {
      toast.error(
        cause instanceof Error && cause.message === 'PAPER_GROUP_NAME_EXISTS'
          ? '已有同名账户'
          : '创建交易账户失败',
      );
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
                    在 K 线显示入场 / 离场点位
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
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setCreating(true)}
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
            {creating && (
              <AccountDialog
                busy={busy}
                onClose={() => setCreating(false)}
                onCreate={create}
              />
            )}
            {!account && (
              <p className="text-sm text-muted-foreground">
                创建第一个模拟交易账户后，即可下单并查看持仓。
              </p>
            )}
            {account && (
              <TradingPanel
                key={selected + (engine ?? '')}
                pluginId={pluginId}
                account={account}
                engine={engine}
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
