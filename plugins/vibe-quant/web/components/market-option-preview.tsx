import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { pluginRequest } from '@app/plugin-sdk/web';
import { indexOptionSeries } from '../../option-families';
import { NEAR_PREFIX } from '../../shared';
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
  type PreviewBasis,
} from '../../option-selection';

const basisLabel: Record<PreviewBasis, string> = {
  recent: '最近配对行情',
  low_volume: '低成交量备选',
  below_intrinsic: '权利金低于内在价值',
  nearest_strike: '按最近行权价',
  futures_strike: '按期货价就近选取',
};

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
  preferenceSymbol,
  selectedSymbol,
  label,
  revision = 0,
  disabled,
  onSelectContract,
}: {
  pluginId: string;
  source: string;
  /** The chart saves a preference. The order ticket uses the rule directly. */
  preferenceSymbol?: string;
  /** Highlight the order target and use compact labels in the ticket toolbar. */
  selectedSymbol?: string;
  label?: string;
  revision?: number;
  disabled?: boolean;
  onSelectContract: (symbol: string) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [view, setView] = useState<{
    source: string;
    revision: number;
    preview?: OptionPreview & { mode?: 'off' | typeof optionMode };
    failed?: boolean;
  }>();
  const current =
    view?.source === source && view.revision === revision ? view : undefined;
  useEffect(() => {
    if (saving) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const query = new URLSearchParams({
      symbol: source,
      ...(preferenceSymbol
        ? { preference: preferenceSymbol }
        : { mode: optionMode }),
    });
    async function refresh() {
      try {
        const preview = await pluginRequest<
          OptionPreview & { mode?: 'off' | typeof optionMode }
        >(pluginId, `/product-sync/option-preview?${query}`, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setView({ source, revision, preview });
      } catch {
        if (controller.signal.aborted) return;
        setView((previous) =>
          previous?.source === source && previous.revision === revision
            ? { ...previous, failed: true }
            : { source, revision, failed: true },
        );
      }
      timer = setTimeout(() => void refresh(), document.hidden ? 60000 : 15000);
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pluginId, source, preferenceSymbol, revision, saving]);

  const nearSeries = preferenceSymbol?.startsWith(NEAR_PREFIX)
    ? indexOptionSeries(source)
    : undefined;
  if (!current?.preview || (!current.preview.available && !nearSeries?.month)) {
    if (preferenceSymbol && !nearSeries) return null;
    return (
      <span role="status" className="text-sm text-muted-foreground">
        {current?.failed
          ? '选约数据读取失败，稍后重试'
          : current?.preview
            ? '此标的暂无已同步的期权合约'
            : '正在选约…'}
      </span>
    );
  }
  const { preview } = current;
  const { asOf } = preview;
  const mode = preview.mode;
  return (
    <>
      {label && <span className="font-mono">{label}</span>}
      {preferenceSymbol && (
        <Select
          value={mode}
          disabled={saving || disabled}
          onValueChange={async (value) => {
            const next = value === optionMode ? optionMode : 'off';
            if (next === mode) return;
            setSaving(true);
            try {
              await pluginRequest(pluginId, '/product-sync/option-preference', {
                method: 'PUT',
                body: JSON.stringify({ symbol: preferenceSymbol, mode: next }),
              });
              setView({
                source,
                revision,
                preview: { available: preview.available, mode: next },
              });
              toast.success('已保存此标的的智能选约规则');
            } catch {
              toast.error('智能选约规则保存失败');
            } finally {
              setSaving(false);
            }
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
      )}
      {!preview.available && nearSeries?.month && (
        <span role="status" className="text-xs text-muted-foreground">
          请在「自动同步品种」中同步 {nearSeries.option}
          {nearSeries.month} 期权
        </span>
      )}
      {preview.available && mode !== 'off' && (
        <span
          role="status"
          className="flex flex-wrap items-center gap-2 text-xs"
        >
          {current.failed ? (
            '选约数据读取失败，稍后重试'
          ) : preview.waitingFor ? (
            `等待 ${preview.waitingFor} 的参考价`
          ) : !asOf ? (
            '正在选约…'
          ) : (
            <>
              {(
                [
                  ['看涨', 'call'],
                  ['看跌', 'put'],
                ] as const
              ).map(([right, key]) => {
                const symbol = preview[key];
                const fallback = preview.fallback?.[key];
                const fallbackText =
                  fallback &&
                  basisLabel[fallback.basis] +
                    (fallback.asOf !== asOf
                      ? ' · ' + closeTime.format(fallback.asOf * 1000)
                      : '');
                return symbol ? (
                  <Button
                    key={right}
                    size="sm"
                    variant={
                      symbol === selectedSymbol ? 'secondary' : 'outline'
                    }
                    disabled={disabled}
                    className="h-7 text-xs"
                    aria-pressed={
                      selectedSymbol ? selectedSymbol === symbol : undefined
                    }
                    aria-label={`选择${right}合约 ${symbol} 模拟交易`}
                    title={
                      selectedSymbol
                        ? [
                            symbol,
                            optionModeName,
                            fallbackText,
                            closeTime.format(asOf * 1000),
                          ]
                            .filter(Boolean)
                            .join(' · ')
                        : undefined
                    }
                    onClick={() => onSelectContract(symbol)}
                  >
                    {right}{' '}
                    <span className="font-mono">
                      {selectedSymbol
                        ? symbol.slice(symbol.indexOf('.') + 1)
                        : symbol}
                    </span>
                    {fallbackText && !selectedSymbol && (
                      <span className="text-muted-foreground">
                        {fallbackText}
                      </span>
                    )}
                  </Button>
                ) : (
                  <Badge key={right} variant="outline">
                    {preview.waitingForTrade?.includes(key)
                      ? `${right} · 等待当日成交`
                      : `未同步有效${right}合约`}
                  </Badge>
                );
              })}
              {!selectedSymbol && (
                <time
                  className="text-muted-foreground"
                  title="北京时间，最近已收盘分钟线"
                  dateTime={new Date(asOf * 1000).toISOString()}
                >
                  截至 {closeTime.format(asOf * 1000)}
                </time>
              )}
            </>
          )}
        </span>
      )}
    </>
  );
}
