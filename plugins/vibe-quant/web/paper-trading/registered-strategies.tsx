import { useEffect, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import { Badge, ScrollArea } from '@app/plugin-ui';
import { MessageSquare } from 'lucide-react';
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
    <section className="min-w-0 space-y-1 rounded-lg border p-3">
      <h3 className="text-sm font-medium">账户策略</h3>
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
              {s.threadId ? (
                <a
                  href={`/threads/${encodeURIComponent(s.threadId)}`}
                  aria-label={`打开「${s.name}」绑定的聊天`}
                  title="打开绑定的聊天"
                  className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-sm font-semibold text-primary underline-offset-2 hover:underline focus-visible:underline"
                >
                  <MessageSquare
                    aria-hidden="true"
                    className="size-3.5 shrink-0"
                  />
                  <span className="break-words">{s.name}</span>
                </a>
              ) : (
                <strong>{s.name}</strong>
              )}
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
