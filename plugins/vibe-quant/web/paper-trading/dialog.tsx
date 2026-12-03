import { useEffect, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/plugin-ui';
import { Plus } from 'lucide-react';
import { toast } from 'sonner';
import type { PaperGroup } from '../../paper-trading';
import type { Engine } from '../../shared';
import { TradingPanel } from './trading-panel';

interface GroupList {
  owner: string;
  groups: PaperGroup[];
}
const preferenceKey = (plugin: string, owner: string) =>
  plugin + ':paper-trading:group:' + owner;
export function PaperTradingDialog({
  pluginId,
  engine,
  initialSymbol,
  marketSymbol,
  onClose,
}: {
  pluginId: string;
  engine?: Engine;
  initialSymbol: string;
  marketSymbol: string;
  onClose: () => void;
}) {
  const [list, setList] = useState<GroupList>();
  const [selected, setSelected] = useState('');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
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
        try {
          stored = localStorage.getItem(preferenceKey(pluginId, data.owner));
        } catch {
          /* Private storage may be unavailable. */
        }
        setList(data);
        setSelected(
          data.groups.find((g) => g.id === stored)?.id ??
            data.groups[0]?.id ??
            '',
        );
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
    setSelected(id);
    setCreating(false);
    setName('');
  }
  async function create() {
    if (!name.trim() || busy || !list) return;
    setBusy(true);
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
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="shrink-0 border-b px-5 py-4">
          <DialogTitle>模拟交易</DialogTitle>
          <DialogDescription>
            按分组查看持仓、成交记录和收益。
          </DialogDescription>
        </DialogHeader>
        <ScrollArea
          className="min-h-0"
          viewportProps={{ className: 'max-h-[calc(90dvh-5.5rem)]' }}
        >
          <div className="space-y-4 p-4 sm:p-5">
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
                {!!list.groups.length && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Label htmlFor="paper-group">交易分组</Label>
                    <Select
                      value={selected}
                      onValueChange={select}
                      disabled={busy}
                    >
                      <SelectTrigger
                        id="paper-group"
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
                {!!selected && !creating && (
                  <TradingPanel
                    key={selected + (engine ?? '')}
                    pluginId={pluginId}
                    groupId={selected}
                    engine={engine}
                    initialSymbol={initialSymbol}
                    marketSymbol={marketSymbol}
                    onBusy={setBusy}
                  />
                )}
              </>
            )}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
