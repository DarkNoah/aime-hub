import { useEffect, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import { Badge, ScrollArea } from '@app/plugin-ui';
import type { PaperStrategySummary } from '../../paper-trading';

const statusText = {
  scheduled: '待开始',
  waiting: '等待行情服务',
  active: '监听中',
  error: '脚本异常',
  stopped: '已停止',
  expired: '已到期',
};
const format = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Shanghai',
});
export function RegisteredStrategies({
  pluginId,
  path,
  onFillsChanged,
}: {
  pluginId: string;
  path: string;
  onFillsChanged: () => void;
}) {
  const [items, setItems] = useState<PaperStrategySummary[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let latest: string | null | undefined;
    const abort = new AbortController();
    async function read() {
      try {
        const activity = await pluginRequest<{
          latest: string | null;
          strategies: PaperStrategySummary[];
        }>(pluginId, path + '/activity', { signal: abort.signal });
        if (abort.signal.aborted) return;
        if (!Array.isArray(activity.strategies))
          throw new Error('无效策略列表');
        setItems(activity.strategies);
        setFailed(false);
        if (latest !== activity.latest) onFillsChanged();
        latest = activity.latest;
      } catch {
        if (!abort.signal.aborted) setFailed(true);
      }
      if (!abort.signal.aborted)
        timer = setTimeout(() => void read(), document.hidden ? 30000 : 5000);
    }
    void read();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [pluginId, path, onFillsChanged]);
  if (!items.length && !failed) return null;
  return (
    <section className="min-w-0 space-y-1 rounded-lg border p-3 lg:col-span-full">
      <h3 className="text-sm font-medium">分组策略</h3>
      {failed && (
        <p role="status" className="text-xs text-muted-foreground">
          策略状态读取失败，正在重试
        </p>
      )}
      <ScrollArea viewportProps={{ className: 'max-h-60' }}>
        {items.map((s) => (
          <div
            key={s.id}
            className="space-y-1 border-b py-2 text-xs last:border-0"
          >
            <div className="flex flex-wrap items-center gap-2">
              <strong>{s.name}</strong>
              <Badge variant={s.status === 'error' ? 'destructive' : 'outline'}>
                {statusText[s.status]}
              </Badge>
              <span className="font-mono">{s.signalSymbol}</span>
            </div>
            <p className="whitespace-pre-wrap break-words">{s.description}</p>
            <p className="text-muted-foreground">
              {format.format(new Date(s.startsAt))} 起
              {s.endsAt ? ' · 至 ' + format.format(new Date(s.endsAt)) : ''}
              {s.lastEventAt
                ? ' · 最近行情 ' + format.format(new Date(s.lastEventAt))
                : ''}
            </p>
            {s.note && <p className="break-words">{s.note}</p>}
          </div>
        ))}
      </ScrollArea>
    </section>
  );
}
