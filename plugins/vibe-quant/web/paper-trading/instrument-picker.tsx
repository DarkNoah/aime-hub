import { useState } from 'react';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  ScrollArea,
} from '@app/plugin-ui';
import { Check, Search } from 'lucide-react';
import { KIND_LABELS, type Instrument } from '../../shared';
import { useMarketSearch } from '../use-market-search';

export function PaperInstrumentPicker({
  pluginId,
  product,
  crypto,
  symbol,
  disabled,
  onSelect,
}: {
  pluginId: string;
  product?: string;
  crypto: boolean;
  symbol: string;
  disabled: boolean;
  onSelect: (symbol: string) => void;
}) {
  const [open, setOpen] = useState(!symbol);
  const [query, setQuery] = useState('');
  const term = query.trim();
  const params = new URLSearchParams({ q: term });
  if (crypto) params.set('accountType', 'crypto');
  if (product) params.set('product', product);
  const path =
    open && (crypto || product || term)
      ? '/paper-trading/instruments?' + params
      : null;
  const results = useMarketSearch<Instrument>(
    pluginId,
    path,
    0,
    term ? 220 : 0,
  );
  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) setQuery('');
  }
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline" disabled={disabled}>
          选择标的
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>选择交易标的</DialogTitle>
          <DialogDescription>
            {product
              ? `${product} 的在市期货与关联期权合约。输入代码或名称也可搜索其他标的。`
              : crypto
                ? '搜索 USDT 现货或永续交易对。永续代码以 -PERP 结尾。'
                : '输入代码或名称搜索股票、期货或期权。'}
          </DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-3 left-3 size-4 text-muted-foreground"
          />
          <Input
            aria-label="搜索交易标的"
            className="pl-9"
            value={query}
            maxLength={100}
            placeholder={
              crypto
                ? '代码或名称，如 BTCUSDT、ETH'
                : '代码或名称，如 IM、MO、600000'
            }
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {path && (
          <ScrollArea
            className="h-[min(50dvh,24rem)]"
            viewportProps={{
              onScroll(event) {
                const viewport = event.currentTarget;
                if (
                  results.nextCursor &&
                  !results.error &&
                  viewport.scrollHeight -
                    viewport.scrollTop -
                    viewport.clientHeight <
                    80
                )
                  void results.loadMore();
              },
            }}
          >
            {results.items.map((item) => (
              <Button
                key={item.symbol}
                variant="ghost"
                className="h-auto w-full justify-between gap-2 rounded-none border-b py-2 text-left"
                aria-pressed={item.symbol === symbol}
                onClick={() => {
                  changeOpen(false);
                  onSelect(item.symbol);
                }}
              >
                <span className="min-w-0">
                  <span className="block truncate font-mono">
                    {item.symbol}
                  </span>
                  <span className="block truncate text-xs font-normal text-muted-foreground">
                    {item.name}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  {item.symbol === symbol && <Check className="size-4" />}
                  <Badge variant="secondary">{KIND_LABELS[item.kind]}</Badge>
                </span>
              </Button>
            ))}
            {(results.loading || (!results.error && !results.items.length)) && (
              <p
                role="status"
                className="py-6 text-center text-sm text-muted-foreground"
              >
                {results.loading
                  ? '正在读取标的…'
                  : term
                    ? '未找到匹配的可交易标的'
                    : '当前品种暂无可选合约'}
              </p>
            )}
            {results.error && (
              <p
                role="alert"
                className="py-2 text-center text-sm text-destructive"
              >
                读取交易标的失败
              </p>
            )}
            {(results.nextCursor || results.error) && (
              <Button
                variant="ghost"
                className="w-full"
                disabled={results.loadingMore}
                onClick={() =>
                  results.nextCursor ? void results.loadMore() : results.retry()
                }
              >
                {results.error
                  ? '重试'
                  : results.loadingMore
                    ? '正在加载…'
                    : '加载更多合约'}
              </Button>
            )}
          </ScrollArea>
        )}
      </DialogContent>
    </Dialog>
  );
}
