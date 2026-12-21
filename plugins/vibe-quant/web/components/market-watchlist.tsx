import {
  Badge,
  Button,
  ScrollArea,
  SortableList,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@app/plugin-ui';
import {
  ChevronDown,
  ChevronRight,
  GripVertical,
  Plus,
  Search,
  Star,
  Trash2,
} from 'lucide-react';
import {
  instrumentKindLabel,
  type Engine,
  type InstrumentKind,
  type Quote,
  type WatchItem,
} from '../../shared';
import { pricePrecision } from '../readout-format';
import {
  WATCHLIST_CATEGORIES,
  type WatchlistCategory,
  type WatchlistFilter,
  type WatchlistGroup,
} from '../watchlist-order';
import { ProductSyncPicker } from './product-sync-picker';

const formatPrice = (value?: number | null, tick?: number) =>
  value == null
    ? '—'
    : value.toLocaleString('zh-CN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: tick ? Math.max(2, pricePrecision(tick)) : 3,
      });

const calcChange = (quote?: Quote) =>
  quote?.last != null && quote.preClose
    ? (quote.last / quote.preClose - 1) * 100
    : null;

const emptyCategoryHint = (category: WatchlistCategory, binance: boolean) => {
  if (category === 'stock') return '搜索 000852、600519 等股票或指数标的。';
  if (category === 'future') return '搜索 IM近月、IM主连、IM2610 或 MO。';
  return binance
    ? '搜索 BTC、ETH 等加密货币现货或永续合约。'
    : '请在插件配置中启用 Binance 行情源后添加加密标的。';
};

export interface MarketWatchlistProps {
  pluginId: string;
  engines: Engine[];
  groups: WatchlistGroup<WatchItem>[];
  totalCount: number;
  quotes: Quote[];
  selected: string;
  loading: boolean;
  busy: string;
  activeCategory: WatchlistFilter;
  collapsed: ReadonlySet<WatchlistCategory>;
  onCategoryChange: (category: WatchlistFilter) => void;
  onToggleCollapse: (category: WatchlistCategory) => void;
  onSelect: (symbol: string) => void;
  onReorder: (
    category: WatchlistCategory,
    visibleSymbols: string[],
    fromSymbol: string,
    toSymbol: string,
  ) => void;
  onToggleEnabled: (symbol: string, enabled: boolean) => void;
  onDelete: (symbol: string) => void;
  onOpenSearch: (kind?: InstrumentKind | 'all') => void;
  onSyncCoverage: (coverage: number | null) => void;
}

export function MarketWatchlist({
  pluginId,
  engines,
  groups,
  totalCount,
  quotes,
  selected,
  loading,
  busy,
  activeCategory,
  collapsed,
  onCategoryChange,
  onToggleCollapse,
  onSelect,
  onReorder,
  onToggleEnabled,
  onDelete,
  onOpenSearch,
  onSyncCoverage,
}: MarketWatchlistProps) {
  const quoteBySymbol = new Map(quotes.map((quote) => [quote.symbol, quote]));
  const binanceEnabled = engines.includes('binance');
  const countByCategory = new Map(
    groups.map((group) => [group.id, group.items.length]),
  );

  function renderCategoryList(group: WatchlistGroup<WatchItem>) {
    const visibleSymbols = group.items.map((item) => item.symbol);
    return (
      <SortableList
        items={group.items}
        getId={(entry) => entry.symbol}
        getLabel={(entry) => entry.name}
        handleTitle="拖动排序（聚焦后可用上下方向键）"
        handleAriaLabel={(entry) => `拖动排序 ${entry.name}`}
        onReorder={(fromSymbol, toSymbol) =>
          onReorder(group.id, visibleSymbols, fromSymbol, toSymbol)
        }
        renderOverlay={(entry) => {
          const quote = quoteBySymbol.get(entry.symbol);
          return (
            <div className="flex w-52 items-center gap-2 rounded-md border bg-popover px-2.5 py-2 text-popover-foreground shadow-md">
              <GripVertical className="size-3.5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium">{entry.name}</div>
                <div className="truncate font-mono text-[10px] text-muted-foreground">
                  {entry.symbol}
                </div>
              </div>
              <span className="shrink-0 text-xs font-medium tabular-nums">
                {formatPrice(quote?.last, entry.priceTick)}
              </span>
            </div>
          );
        }}
      >
        {(entry, { handle, setDragNodeRef, dragListeners, canMove }) => {
          const quote = quoteBySymbol.get(entry.symbol);
          const delta = calcChange(quote);
          const underlying = quote?.underlying || entry.underlying;
          const isSelected = selected === entry.symbol;
          const changeColor =
            delta == null || delta === 0
              ? 'text-muted-foreground'
              : delta > 0
                ? 'text-red-600 dark:text-red-400'
                : 'text-emerald-700 dark:text-emerald-400';
          return (
            <div
              className={`border-b transition-colors ${isSelected ? 'bg-accent' : 'hover:bg-muted/60'}`}
            >
              <div
                ref={setDragNodeRef}
                {...dragListeners}
                className="flex items-stretch"
              >
                {handle}
                <button
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => onSelect(entry.symbol)}
                  className={`min-w-0 flex-1 py-3 pr-3.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring ${canMove ? 'pl-1' : 'pl-4'}`}
                >
                  <span className="flex items-center justify-between gap-2.5">
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">
                        {entry.name}
                      </span>
                      <span className="mt-1 block truncate font-mono text-[11px] text-muted-foreground">
                        {entry.symbol}
                      </span>
                      <span className="mt-1 block text-[11px] text-muted-foreground">
                        {instrumentKindLabel(entry)}
                        {entry.expired
                          ? ' · 已到期'
                          : !entry.enabled && ' · 实时已暂停'}
                      </span>
                    </span>
                    <span
                      className={`shrink-0 text-right tabular-nums ${changeColor}`}
                    >
                      <span className="block text-sm">
                        {formatPrice(quote?.last, entry.priceTick)}
                      </span>
                      <span className="mt-1 block text-xs">
                        {delta == null
                          ? '等待行情'
                          : `${delta > 0 ? '+' : ''}${delta.toFixed(2)}%`}
                      </span>
                    </span>
                  </span>
                  {underlying && (
                    <span className="mt-2 block break-all text-[11px] text-muted-foreground">
                      当前标的：
                      <span className="font-mono">{underlying}</span>
                    </span>
                  )}
                </button>
              </div>
              {isSelected && (
                <div className="flex items-center justify-between gap-3 px-4 pb-3">
                  <label className="flex items-center gap-2 text-xs">
                    <Switch
                      checked={entry.enabled}
                      disabled={!!busy || entry.expired || entry.historyOnly}
                      onCheckedChange={(enabled) =>
                        onToggleEnabled(entry.symbol, enabled)
                      }
                      aria-label={`${entry.name} 自动同步`}
                    />
                    自动同步
                  </label>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`移除 ${entry.name} 自选`}
                    disabled={!!busy}
                    onClick={() => onDelete(entry.symbol)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              )}
            </div>
          );
        }}
      </SortableList>
    );
  }

  const activeGroup =
    activeCategory === 'all'
      ? undefined
      : groups.find((group) => group.id === activeCategory);
  const nonEmptyGroups = groups.filter((group) => group.items.length > 0);

  return (
    <aside
      aria-labelledby="market-watchlist-title"
      className="flex min-h-0 min-w-0 flex-col border-b lg:border-r lg:border-b-0"
    >
      <div className="shrink-0 border-b p-4">
        <Button
          variant="outline"
          className="w-full justify-start text-muted-foreground"
          onClick={() => onOpenSearch('all')}
        >
          <Search className="mr-2 size-4" />
          搜索代码或名称
          <Plus className="ml-auto size-4" />
        </Button>
      </div>
      <div className="flex shrink-0 items-center justify-between px-4 pt-4 pb-2">
        <h2
          id="market-watchlist-title"
          className="flex items-center gap-2 text-sm font-medium"
        >
          <Star className="size-4 text-primary" />
          我的自选
          <Badge variant="secondary">{totalCount}</Badge>
        </h2>
      </div>
      {engines.includes('tqsdk') && (
        <div className="shrink-0 px-4 pb-2">
          <ProductSyncPicker
            key={pluginId}
            pluginId={pluginId}
            onCoverage={onSyncCoverage}
          />
        </div>
      )}
      <div className="shrink-0 border-b px-3 pb-2.5">
        <Tabs
          value={activeCategory}
          onValueChange={(value) => onCategoryChange(value as WatchlistFilter)}
          className="gap-0"
        >
          <TabsList
            className="grid h-8 w-full grid-cols-4"
            aria-label="自选分类"
          >
            <TabsTrigger
              value="all"
              className="px-1 text-xs"
              title={`全部（${totalCount}）`}
            >
              全部
            </TabsTrigger>
            {WATCHLIST_CATEGORIES.map((category) => (
              <TabsTrigger
                key={category.id}
                value={category.id}
                className="px-1 text-xs"
                title={`${category.label}（${countByCategory.get(category.id) ?? 0}）`}
              >
                {category.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      <ScrollArea className="h-[220px] lg:h-[586px] xl:h-0 xl:min-h-0 xl:flex-1">
        {loading ? (
          <p className="p-4 text-sm text-muted-foreground" role="status">
            正在读取自选…
          </p>
        ) : totalCount === 0 ? (
          <div className="space-y-3 px-5 py-10 text-center">
            <p className="text-sm font-medium">暂无自选标的</p>
            <p className="text-xs leading-5 text-muted-foreground">
              搜索 000852、IM近月、MO 或 IM主连，选择要查看的标的。
            </p>
            <Button size="sm" onClick={() => onOpenSearch('all')}>
              <Plus className="mr-1 size-4" />
              添加自选
            </Button>
          </div>
        ) : activeGroup ? (
          activeGroup.items.length > 0 ? (
            renderCategoryList(activeGroup)
          ) : (
            <div className="space-y-3 px-5 py-10 text-center">
              <p className="text-sm font-medium">暂无{activeGroup.label}自选</p>
              <p className="text-xs leading-5 text-muted-foreground">
                {emptyCategoryHint(activeGroup.id, binanceEnabled)}
              </p>
              {(activeGroup.id !== 'crypto' || binanceEnabled) && (
                <Button
                  size="sm"
                  onClick={() => onOpenSearch(activeGroup.searchKind)}
                >
                  <Plus className="mr-1 size-4" />
                  添加{activeGroup.label}自选
                </Button>
              )}
            </div>
          )
        ) : (
          nonEmptyGroups.map((group) => {
            const isCollapsed = collapsed.has(group.id);
            return (
              <section key={group.id} aria-label={`${group.label}自选`}>
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() => onToggleCollapse(group.id)}
                  className="sticky top-0 z-10 flex w-full items-center justify-between gap-2 border-b bg-muted/85 px-3 py-1.5 text-xs font-medium text-muted-foreground backdrop-blur-xs transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span className="flex items-center gap-1.5">
                    {isCollapsed ? (
                      <ChevronRight className="size-3.5 shrink-0" />
                    ) : (
                      <ChevronDown className="size-3.5 shrink-0" />
                    )}
                    <span>{group.label}</span>
                  </span>
                  <span className="rounded bg-background/80 px-1.5 py-0.5 text-[11px] tabular-nums">
                    {group.items.length}
                  </span>
                </button>
                {!isCollapsed && renderCategoryList(group)}
              </section>
            );
          })
        )}
      </ScrollArea>
    </aside>
  );
}
