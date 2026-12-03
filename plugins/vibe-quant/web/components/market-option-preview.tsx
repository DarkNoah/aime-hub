import { useEffect, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import {
  Badge,
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@app/plugin-ui';
import {
  optionMode,
  optionModeName,
  type OptionPreview,
} from '../../option-selection';

const closeTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function MarketOptionPreview({
  pluginId,
  source,
  label,
  revision,
  onSelectContract,
}: {
  pluginId: string;
  source: string;
  label?: string;
  revision: number;
  onSelectContract: (symbol: string) => void;
}) {
  const [mode, setMode] = useState<'off' | typeof optionMode>('off');
  const [view, setView] = useState<{
    source: string;
    revision: number;
    preview: OptionPreview;
    failed?: boolean;
  }>();
  const current =
    view?.source === source && view.revision === revision ? view : undefined;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const query = new URLSearchParams({ symbol: source });
    if (mode !== 'off') query.set('mode', mode);
    async function refresh() {
      try {
        const preview = await pluginRequest<OptionPreview>(
          pluginId,
          `/product-sync/option-preview?${query}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setView({ source, revision, preview });
        if (!preview.available) setMode('off');
      } catch {
        if (controller.signal.aborted) return;
        setView((previous) =>
          previous?.source === source && previous.revision === revision
            ? {
                source,
                revision,
                preview: { available: previous.preview.available },
                failed: true,
              }
            : undefined,
        );
      }
      timer = setTimeout(() => void refresh(), document.hidden ? 60000 : 15000);
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pluginId, source, mode, revision]);

  if (!current?.preview.available) return null;
  const { preview } = current;
  return (
    <>
      {label && <span className="font-mono">{label}</span>}
      <Select
        value={mode}
        onValueChange={(value) => {
          setView({ source, revision, preview: { available: true } });
          setMode(value === optionMode ? optionMode : 'off');
        }}
      >
        <SelectTrigger
          size="sm"
          aria-label="智能选约规则"
          className="h-7 text-xs"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="off">智能选约 · 关闭</SelectItem>
          <SelectItem value={optionMode}>{optionModeName}</SelectItem>
        </SelectContent>
      </Select>
      {mode !== 'off' && (
        <span
          role="status"
          className="flex flex-wrap items-center gap-2 text-xs"
        >
          {current.failed ? (
            '选约数据读取失败，稍后重试'
          ) : preview.waitingFor ? (
            `等待 ${preview.waitingFor} 的同分钟行情`
          ) : !preview.asOf ? (
            '正在选约…'
          ) : (
            <>
              {(
                [
                  ['看涨', preview.call],
                  ['看跌', preview.put],
                ] as const
              ).map(([right, symbol]) =>
                symbol ? (
                  <Button
                    key={right}
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    aria-label={`选择${right}合约 ${symbol} 模拟交易`}
                    onClick={() => onSelectContract(symbol)}
                  >
                    {right} <span className="font-mono">{symbol}</span>
                  </Button>
                ) : (
                  <Badge key={right} variant="outline">
                    {right} 暂无合约
                  </Badge>
                ),
              )}
              <time
                className="text-muted-foreground"
                title="北京时间，最近已收盘分钟线"
                dateTime={new Date(preview.asOf * 1000).toISOString()}
              >
                截至 {closeTime.format(preview.asOf * 1000)}
              </time>
            </>
          )}
        </span>
      )}
    </>
  );
}
