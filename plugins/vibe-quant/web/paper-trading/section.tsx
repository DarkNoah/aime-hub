import { useEffect, useRef, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import {
  Button,
  Input,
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
import type { PaperFill, PaperGroup } from '../../paper-trading';
import type { Engine } from '../../shared';
import type { PaperOrderTarget } from './order-ticket';
import { TradingPanel } from './trading-panel';

interface GroupList {
  owner: string;
  groups: PaperGroup[];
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
  const [list, setList] = useState<GroupList>();
  const [selected, setSelected] = useState('');
  const [showMarkers, setShowMarkers] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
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
    void pluginRequest<GroupList>(pluginId, '/paper-trading/groups', {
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
        setCreating(!data.groups.length);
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
    setName('');
  }
  async function create() {
    if (!name.trim() || busy || !list) return;
    onBusy(true);
    try {
      const group = await pluginRequest<PaperGroup>(
        pluginId,
        '/paper-trading/groups',
        { method: 'POST', body: JSON.stringify({ name: name.trim() }) },
      );
      setList({ ...list, groups: [...list.groups, group] });
      select(group.id);
      toast.success('已创建交易分组');
    } catch (cause) {
      toast.error(
        cause instanceof Error && cause.message === 'PAPER_GROUP_NAME_EXISTS'
          ? '已有同名分组'
          : '创建交易分组失败',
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
        {!!list?.groups.length && (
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
            <Label htmlFor="paper-group">交易分组</Label>
            <Select value={selected} onValueChange={select} disabled={busy}>
              <SelectTrigger id="paper-group" className="min-w-32 max-w-60">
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
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setCreating(!creating)}
            >
              <Plus className="size-4" />
              新建分组
            </Button>
          </div>
        )}
      </div>
      <div className="space-y-3 p-3 sm:p-4">
        {error ? (
          <div role="alert">
            读取交易分组失败{' '}
            <Button
              size="sm"
              variant="outline"
              onClick={() => setRetry((r) => r + 1)}
            >
              重试
            </Button>
          </div>
        ) : !list ? (
          <p role="status">正在读取交易分组…</p>
        ) : (
          <>
            {creating && (
              <form
                className="grid gap-2 rounded-lg border p-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  void create();
                }}
              >
                <Label htmlFor="paper-group-name">
                  {list.groups.length ? '新分组名称' : '创建第一个交易分组'}
                </Label>
                {!list.groups.length && (
                  <p className="text-xs text-muted-foreground">
                    创建后即可模拟下单，成交会记入所选分组。
                  </p>
                )}
                <div className="flex gap-2">
                  <Input
                    id="paper-group-name"
                    maxLength={80}
                    value={name}
                    autoComplete="off"
                    placeholder="分组名称"
                    disabled={busy}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <Button type="submit" disabled={!name.trim() || busy}>
                    创建分组
                  </Button>
                </div>
              </form>
            )}
            {!!selected && (
              <TradingPanel
                key={selected + (engine ?? '')}
                pluginId={pluginId}
                groupId={selected}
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
