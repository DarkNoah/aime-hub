import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { pluginRequest, type PluginPageProps } from '@app/plugin-sdk/web';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  ScrollArea,
  Switch,
} from '@app/plugin-ui';
import {
  ChartCandlestick,
  Plus,
  Search,
  Star,
  Trash2,
  WalletCards,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  KIND_LABELS,
  type Engine,
  type Instrument,
  type InstrumentKind,
  type OrderBook,
  type Quote,
  type SyncStatus,
  type WatchItem,
} from '../shared';
import { MarketChartPanel } from './components/market-chart-panel';
import { basisProduct, defaultBasisReferences } from '../rolling-basis';
import { isBinanceAnalytics, supportsGex } from '../gex';
import { ProductSyncPicker } from './components/product-sync-picker';
import { PaperTradingSection } from './paper-trading/section';
import type { PaperFill } from '../paper-trading';
import { selectPaperChartFills } from './trade-markers';
import type { PaperOrderTarget } from './paper-trading/order-ticket';
import { MarketOptionPreview } from './components/market-option-preview';
import { useMarketSearch } from './use-market-search';
import { useMarketView } from './use-market-view';
import { derivedPeriod } from '../server/bar-periods';
import { useMarketBars } from './use-market-bars';
import {
  parseChartPeriod,
  readChartPeriod,
  type ChartPeriod,
} from './chart-period';
import { pricePrecision } from './readout-format';
import { OrderBookPanel } from './order-book';
import { useStrategyHints } from './signals/use-strategy-hints';
import { useStrategyVisibility } from './signals/use-strategy-visibility';
import { StrategyHints } from './signals/strategy-hints';
import { MarketPositionsPanel } from './signals/market-positions-panel';
import {
  MonitorParametersDialog,
  type NamedMonitor,
} from './signals/monitor-parameters';
import {
  marketSearch,
  marketPageUrl,
  readMarketChartTarget,
  type MarketViewTarget,
} from '../market-navigation';

const price = (value?: number | null, tick?: number) =>
  value == null
    ? '—'
    : value.toLocaleString('zh-CN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: tick ? Math.max(2, pricePrecision(tick)) : 3,
      });
const quantity = (value?: number | null) =>
  value == null
    ? '—'
    : Intl.NumberFormat('zh-CN', {
        notation: 'compact',
        maximumFractionDigits: 2,
      }).format(value);
const change = (quote?: Quote) =>
  quote?.last != null && quote.preClose
    ? (quote.last / quote.preClose - 1) * 100
    : null;
const errorText = (error: unknown) =>
  error instanceof Error && error.message === 'SUBSCRIPTION_LIMIT'
    ? '已达到合并订阅上限，请调整插件参数或暂停其他订阅'
    : error instanceof Error && error.message === 'UNSUPPORTED_INSTRUMENT'
      ? '当前数据引擎不支持此标的，请切换引擎'
      : '操作失败，请检查连接与插件状态后重试';

export function MarketPage({
  pluginId,
  locationSearch,
  navigateToSearch,
}: PluginPageProps) {
  const strategyVisibility = useStrategyVisibility();
  const [parameterMonitor, setParameterMonitor] = useState<NamedMonitor>();
  const [paperSelection, setPaperSelection] = useState<{
    chartSymbol: string;
    target: PaperOrderTarget;
    followMarket: boolean;
  } | null>(null);
  const [paperBusy, setPaperBusy] = useState(false);
  const [paperFills, setPaperFills] = useState<PaperFill[]>();
  const [positionsRevision, setPositionsRevision] = useState(0);
  const [browserSearch, setBrowserSearch] = useState(
    () => window.location.search,
  );
  const searchString = locationSearch ?? browserSearch;
  const chartTarget = useMemo(
    () => readMarketChartTarget(searchString),
    [searchString],
  );
  const invalidTarget =
    !chartTarget && new URLSearchParams(searchString).has('symbol');
  const [list, setList] = useState<WatchItem[]>([]);
  const selected =
    chartTarget?.symbol ?? (invalidTarget ? '' : (list[0]?.symbol ?? ''));
  const watched = list.find((entry) => entry.symbol === selected);
  useEffect(() => {
    if (navigateToSearch) return;
    const restore = () => setBrowserSearch(window.location.search);
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [navigateToSearch]);
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [orderBooks, setOrderBooks] = useState<OrderBook[]>([]);
  const [engines, setEngines] = useState<Engine[]>([]);
  const [status, setStatus] = useState<SyncStatus>();
  const [basisReferences, setBasisReferences] = useState(
    defaultBasisReferences,
  );
  const [syncCoverage, setSyncCoverage] = useState<number | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [listError, setListError] = useState('');
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<InstrumentKind | 'all'>('all');
  const search = useMarketSearch<Instrument>(
    pluginId,
    searchOpen
      ? `/instruments?paged=1&q=${encodeURIComponent(query)}&kind=${kind}`
      : null,
  );
  const [busy, setBusy] = useState('');
  const busyRef = useRef(false);
  const viewSymbol =
    chartTarget &&
    !chartTarget.monitor &&
    (!watched?.enabled || watched.expired || watched.historyOnly) &&
    (status || reconnecting)
      ? selected
      : '';
  const lookup = useMarketView(pluginId, viewSymbol, retry);
  const view = lookup?.view;
  const [preferredPeriod, setPreferredPeriod] = useState(readChartPeriod);
  const preferredDuration =
    preferredPeriod === 'intraday' ? 60 : preferredPeriod;
  const sourceDuration =
    derivedPeriod(preferredDuration, undefined, status?.engine)?.source ??
    preferredDuration;
  const available = view?.availableDurations;
  const period =
    chartTarget?.duration !== undefined
      ? parseChartPeriod(String(chartTarget.duration))
      : available?.length && !available.includes(sourceDuration)
        ? parseChartPeriod(String(available[0]))
        : preferredPeriod;
  const readableSymbol =
    chartTarget?.monitor || view || watched ? selected : '';
  const isIntraday = period === 'intraday';
  const duration = isIntraday ? 60 : period;
  const identity = `${chartTarget?.monitor ?? status?.engine ?? ''}:${selected}:${period}`;
  const marketBars = useMarketBars({
    pluginId,
    symbol: readableSymbol,
    stream: !(
      watched?.expired ||
      watched?.historyOnly ||
      view?.mode === 'history' ||
      view?.mode === 'limit'
    ),
    duration,
    intraday: isIntraday,
    identity,
    retry,
    barsPath: chartTarget?.monitor
      ? `/bars?symbol=${encodeURIComponent(selected)}&monitor=${encodeURIComponent(chartTarget.monitor)}`
      : undefined,
  });
  const locateTarget = useEffectEvent(() => {
    if (readableSymbol && chartTarget?.time !== undefined)
      void marketBars.navigate(chartTarget.time);
  });
  useEffect(() => {
    locateTarget();
  }, [chartTarget, identity, readableSymbol]);
  function navigateChart(target: MarketViewTarget, replace = false) {
    const query = marketSearch(target);
    if (query === searchString && window.location.pathname === '/vibe-quant')
      return;
    if (navigateToSearch) navigateToSearch(query, replace);
    else {
      window.history[replace ? 'replaceState' : 'pushState'](
        null,
        '',
        marketPageUrl(target),
      );
      setBrowserSearch(query);
    }
  }
  function selectSymbol(symbol: string) {
    navigateChart({ symbol });
  }
  function selectPeriod(next: ChartPeriod) {
    setPreferredPeriod(next);
    if (chartTarget) navigateChart({ ...chartTarget, duration: next }, true);
  }
  const hints = useStrategyHints(
    pluginId,
    readableSymbol,
    status?.engine,
    marketBars.bars[0]?.time,
    marketBars.bars.length
      ? marketBars.bars.at(-1)!.time + duration
      : undefined,
  );
  const chartEngine = chartTarget?.monitor
    ? hints.items.find(
        (hint) =>
          hint.id === chartTarget.monitor ||
          hint.attachment_id === chartTarget.monitor,
      )?.engine
    : status?.engine;
  const chartFills = useMemo(
    () =>
      paperFills && chartEngine
        ? selectPaperChartFills(paperFills, selected, chartEngine)
        : undefined,
    [paperFills, selected, chartEngine],
  );
  async function removeMonitor(monitor: NamedMonitor) {
    if (!(await hints.change(monitor, { deleted: true, enabled: false })))
      return;
    strategyVisibility.setVisible(monitor.attachment_id ?? monitor.id, true);
    if (
      chartTarget?.monitor &&
      (chartTarget.monitor === monitor.id ||
        chartTarget.monitor === monitor.attachment_id)
    ) {
      navigateChart({ symbol: selected }, true);
    }
    setPositionsRevision((value) => value + 1);
  }
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void pluginRequest<WatchItem[]>(pluginId, '/watchlist', {
      signal: controller.signal,
    })
      .then((items) => {
        if (controller.signal.aborted) return;
        setList(items);
        setListError('');
      })
      .catch(() => {
        if (!controller.signal.aborted) setListError('无法读取自选列表');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [pluginId, retry]);
  const snapshotSymbol = chartTarget?.monitor ? '' : selected;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const data = await pluginRequest<{
          status: SyncStatus;
          engines: Engine[];
          quotes: Quote[];
          orderBooks: OrderBook[];
          basisReferences?: Record<string, string>;
        }>(
          pluginId,
          snapshotSymbol
            ? `/snapshot?symbol=${encodeURIComponent(snapshotSymbol)}`
            : '/snapshot',
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setQuotes(data.quotes);
          setOrderBooks(data.orderBooks ?? []);
          setStatus(data.status);
          setEngines(data.engines);
          setBasisReferences(data.basisReferences ?? defaultBasisReferences);
          setReconnecting(false);
        }
      } catch {
        if (!controller.signal.aborted) setReconnecting(true);
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => void poll(), document.hidden ? 10000 : 2000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pluginId, retry, snapshotSymbol]);
  async function mutate(
    symbol: string,
    action: 'add' | 'delete' | 'toggle',
    enabled?: boolean,
  ) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(symbol);
    try {
      if (action === 'add') {
        const item = await pluginRequest<WatchItem>(pluginId, '/watchlist', {
          method: 'POST',
          body: JSON.stringify({ symbol }),
        });
        setList((current) =>
          current.some((entry) => entry.symbol === symbol)
            ? current.map((entry) => (entry.symbol === symbol ? item : entry))
            : [...current, item],
        );
        selectSymbol(symbol);
        setSearchOpen(false);
        toast.success(
          item.enabled
            ? '已加入自选，自动同步已开启'
            : '已加入自选，可查看本地 K 线',
        );
      } else if (action === 'delete') {
        if (selected === symbol && !chartTarget)
          navigateChart({ symbol }, true);
        await pluginRequest(
          pluginId,
          `/watchlist/${encodeURIComponent(symbol)}`,
          { method: 'DELETE' },
        );
        setList((current) =>
          current.filter((entry) => entry.symbol !== symbol),
        );
        toast.success('已移除自选');
      } else {
        await pluginRequest(
          pluginId,
          `/watchlist/${encodeURIComponent(symbol)}`,
          { method: 'PATCH', body: JSON.stringify({ enabled }) },
        );
        setList((current) =>
          current.map((entry) =>
            entry.symbol === symbol ? { ...entry, enabled: !!enabled } : entry,
          ),
        );
        toast.success(enabled ? '已开启自动同步' : '已暂停此自选的自动同步');
      }
    } catch (cause) {
      toast.error(errorText(cause));
    } finally {
      busyRef.current = false;
      setBusy('');
    }
  }
  const item: Instrument | undefined =
    view?.instrument ??
    watched ??
    (chartTarget?.monitor
      ? {
          symbol: selected,
          name: selected,
          kind: 'future',
          exchange: '',
          product: '',
          underlying: '',
          expired: false,
          priceTick: marketBars.priceTick ?? 0.01,
        }
      : undefined);
  const currentQuote = quotes.find((entry) => entry.symbol === selected);
  const family = basisProduct(selected);
  const basisSpot = family && basisReferences[family];
  const optionSource =
    item?.kind === 'continuous'
      ? currentQuote?.underlying || item.underlying
      : selected;
  const marketSymbol =
    item?.kind === 'continuous' ? optionSource || '' : selected;
  const paperTicket = paperSelection?.target ?? null;
  function openMarketTicket() {
    setPaperSelection({
      chartSymbol: selected,
      target: { symbol: marketSymbol },
      followMarket: true,
    });
  }
  if (
    paperSelection &&
    !paperBusy &&
    !paperSelection.target.entryId &&
    (paperSelection.chartSymbol !== selected ||
      (paperSelection.followMarket &&
        paperSelection.target.symbol !== marketSymbol))
  ) {
    openMarketTicket();
  }
  function changePaperTicket(target: PaperOrderTarget | null) {
    setPaperSelection(
      target ? { chartSymbol: selected, target, followMarket: false } : null,
    );
  }
  const crypto = item?.kind === 'crypto';
  const tradeButton = (
    <Button
      size="sm"
      variant={paperTicket ? 'secondary' : 'outline'}
      aria-expanded={!!paperTicket}
      aria-controls="market-paper-trading"
      disabled={paperBusy}
      onClick={() =>
        paperTicket ? setPaperSelection(null) : openMarketTicket()
      }
    >
      <WalletCards className="size-4" />
      模拟交易
    </Button>
  );
  let viewLabel = '实时行情';
  if (chartTarget?.time !== undefined) viewLabel = '交易定位';
  else if (lookup?.error || (viewSymbol && !view) || reconnecting)
    viewLabel = '连接中';
  else if (view?.mode === 'limit') viewLabel = '实时名额已满';
  else if (view?.mode === 'history' || item?.expired || item?.historyOnly)
    viewLabel = '历史行情';
  return (
    <div className="flex min-w-0 flex-col gap-4" data-page-width="full">
      {listError && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm"
        >
          <span>{listError}</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setRetry((value) => value + 1)}
          >
            重试
          </Button>
        </div>
      )}
      <div className="grid min-h-0 min-w-0 overflow-hidden rounded-xl border bg-card lg:grid-cols-[240px_minmax(0,1fr)] xl:h-[max(32rem,calc(100dvh-22rem))] xl:grid-cols-[220px_minmax(0,1fr)_340px] xl:grid-rows-[minmax(0,1fr)] 2xl:grid-cols-[260px_minmax(0,1fr)_360px]">
        <aside
          aria-labelledby="market-watchlist-title"
          className="flex min-h-0 min-w-0 flex-col border-b lg:border-r lg:border-b-0"
        >
          <div className="shrink-0 border-b p-4">
            <Button
              variant="outline"
              className="w-full justify-start text-muted-foreground"
              onClick={() => setSearchOpen(true)}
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
              <Badge variant="secondary">{list.length}</Badge>
            </h2>
          </div>
          {engines.includes('tqsdk') && (
            <div className="shrink-0 px-4 pb-2">
              <ProductSyncPicker
                key={pluginId}
                pluginId={pluginId}
                onCoverage={setSyncCoverage}
              />
            </div>
          )}
          <ScrollArea className="h-[220px] lg:h-[586px] xl:h-0 xl:min-h-0 xl:flex-1">
            {loading ? (
              <p className="p-4 text-sm text-muted-foreground" role="status">
                正在读取自选…
              </p>
            ) : list.length ? (
              list.map((entry) => {
                const q = quotes.find((value) => value.symbol === entry.symbol);
                const d = change(q);
                const underlying = q?.underlying || entry.underlying;
                const isSelected = selected === entry.symbol;
                const changeColor =
                  d == null || d === 0
                    ? 'text-muted-foreground'
                    : d > 0
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-emerald-700 dark:text-emerald-400';
                return (
                  <div
                    key={entry.symbol}
                    className={`border-b ${isSelected ? 'bg-accent' : ''}`}
                  >
                    <button
                      aria-pressed={isSelected}
                      onClick={() => selectSymbol(entry.symbol)}
                      className={`w-full px-4 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring ${isSelected ? '' : 'hover:bg-muted/60'}`}
                    >
                      <span className="flex items-center justify-between gap-3">
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium">
                            {entry.name}
                          </span>
                          <span className="mt-1 block truncate font-mono text-[11px] text-muted-foreground">
                            {entry.symbol}
                          </span>
                          <span className="mt-1 block text-[11px] text-muted-foreground">
                            {KIND_LABELS[entry.kind]}
                            {entry.expired
                              ? ' · 已到期'
                              : !entry.enabled && ' · 实时已暂停'}
                          </span>
                        </span>
                        <span
                          className={`shrink-0 text-right tabular-nums ${changeColor}`}
                        >
                          <span className="block text-sm">
                            {price(q?.last, entry.priceTick)}
                          </span>
                          <span className="mt-1 block text-xs">
                            {d == null
                              ? '等待行情'
                              : `${d > 0 ? '+' : ''}${d.toFixed(2)}%`}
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
                    {isSelected && (
                      <div className="flex items-center justify-between gap-3 px-4 pb-3">
                        <label className="flex items-center gap-2 text-xs">
                          <Switch
                            checked={entry.enabled}
                            disabled={
                              !!busy || entry.expired || entry.historyOnly
                            }
                            onCheckedChange={(enabled) =>
                              void mutate(entry.symbol, 'toggle', enabled)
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
                          onClick={() => void mutate(entry.symbol, 'delete')}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              <div className="space-y-3 px-5 py-10 text-center">
                <p className="text-sm font-medium">暂无自选标的</p>
                <p className="text-xs leading-5 text-muted-foreground">
                  搜索 000852、IM2610、MO 或 IM主连，选择要查看的标的。
                </p>
                <Button size="sm" onClick={() => setSearchOpen(true)}>
                  <Plus className="mr-1 size-4" />
                  添加自选
                </Button>
              </div>
            )}
          </ScrollArea>
        </aside>
        <section className="flex min-h-0 min-w-0 flex-col">
          {item ? (
            <>
              <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2 text-xs empty:hidden">
                {chartTarget && (
                  <>
                    {item.name !== selected && (
                      <span className="font-medium">{item.name}</span>
                    )}
                    <span className="min-w-0 truncate font-mono">
                      {selected}
                    </span>
                    <Badge variant="outline">{viewLabel}</Badge>
                    {currentQuote?.last != null && (
                      <span className="tabular-nums">
                        {price(currentQuote.last, item.priceTick)}
                      </span>
                    )}
                    {currentQuote?.time != null && (
                      <time
                        className="text-muted-foreground"
                        dateTime={new Date(
                          currentQuote.time * 1000,
                        ).toISOString()}
                      >
                        {new Date(currentQuote.time * 1000).toLocaleString(
                          'zh-CN',
                          { timeZone: 'Asia/Shanghai', hour12: false },
                        )}
                      </time>
                    )}
                  </>
                )}
                {status?.engine === 'tqsdk' &&
                  syncCoverage !== null &&
                  !chartTarget?.monitor &&
                  !item.expired &&
                  !item.historyOnly &&
                  item.kind !== 'option' &&
                  optionSource && (
                    <MarketOptionPreview
                      key={`${pluginId}:${selected}`}
                      pluginId={pluginId}
                      source={optionSource}
                      preferenceSymbol={selected}
                      revision={syncCoverage}
                      disabled={paperBusy}
                      onSelectContract={(symbol) =>
                        changePaperTicket({ symbol, optionSource })
                      }
                      label={chartTarget ? undefined : item.name || selected}
                    />
                  )}
              </div>
              <MarketChartPanel
                replayLeadingAction={tradeButton}
                chartClassName="min-h-[440px] lg:min-h-[560px] xl:min-h-0"
                toolbarActions={(replay) => (
                  <StrategyHints
                    key={`${status?.engine}:${selected}`}
                    pluginId={pluginId}
                    instrument={item}
                    hints={hints}
                    onJumpToEntry={marketBars.navigate}
                    onEditParameters={setParameterMonitor}
                    onRemove={removeMonitor}
                    replay={replay}
                  />
                )}
                strategyHints={hints.items}
                paperFills={chartFills}
                hiddenStrategyIds={strategyVisibility.hiddenStrategyIds}
                view={marketBars}
                identity={identity}
                drawingSharedScope={`${chartTarget?.monitor ?? status?.engine ?? ''}:${selected}`}
                period={period}
                onPeriodChange={selectPeriod}
                emptyHint={
                  view?.mode === 'history'
                    ? '本地没有此周期的 K 线，可切换其他周期查看。'
                    : view?.mode === 'limit'
                      ? '实时订阅名额已满，当前周期暂无已缓存 K 线。'
                      : undefined
                }
                priceTick={item.priceTick}
                gexSource={
                  !chartTarget?.monitor &&
                  (status?.engine === 'tqsdk' ||
                    status?.engine === 'binance') &&
                  supportsGex(selected)
                    ? {
                        pluginId,
                        symbol: selected,
                        live:
                          !item.expired &&
                          !item.historyOnly &&
                          view?.mode !== 'history',
                      }
                    : undefined
                }
                basisSource={
                  !chartTarget?.monitor &&
                  basisSpot &&
                  status &&
                  (item.kind === 'future' || item.kind === 'continuous')
                    ? {
                        pluginId,
                        symbol: selected,
                        spot: basisSpot,
                        engine: status.engine,
                        live:
                          !item.expired &&
                          !item.historyOnly &&
                          view?.mode !== 'history',
                        actual:
                          item.kind === 'continuous' &&
                          optionSource &&
                          basisProduct(optionSource) === family &&
                          !optionSource.startsWith('KQ.')
                            ? optionSource
                            : undefined,
                      }
                    : undefined
                }
                footprintAvailable={
                  !chartTarget?.monitor &&
                  item.kind !== 'option' &&
                  (!crypto || isBinanceAnalytics(selected)) &&
                  item.assetClass !== 'index' &&
                  (!selected.startsWith('KQ.') || selected.startsWith('KQ.m@'))
                }
                volumeProfileSource={
                  chartTarget?.monitor || crypto
                    ? undefined
                    : {
                        pluginId,
                        path: `/volume-profile?symbol=${encodeURIComponent(selected)}`,
                      }
                }
              />
            </>
          ) : (
            <div className="flex min-h-[500px] flex-1 items-center justify-center p-8 text-center xl:min-h-0">
              <div className="max-w-md">
                <ChartCandlestick className="mx-auto mb-5 size-10 text-primary/70" />
                <h2 className="text-lg font-medium">
                  {invalidTarget
                    ? '行情链接参数有误'
                    : chartTarget
                      ? lookup?.error
                        ? '无法打开该标的'
                        : '正在打开行情…'
                      : '选择行情标的'}
                </h2>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">
                  {chartTarget
                    ? selected
                    : '搜索代码或名称，可直接查看行情和本地历史。'}
                  {lookup?.error && ' · 请检查合约代码、数据源和本地缓存。'}
                </p>
                {lookup?.error && (
                  <Button
                    variant="outline"
                    className="mt-5 mr-2"
                    onClick={() => setRetry((value) => value + 1)}
                  >
                    重试
                  </Button>
                )}
                <Button className="mt-5" onClick={() => setSearchOpen(true)}>
                  <Search className="mr-2 size-4" />
                  搜索行情
                </Button>
                <div className="mt-2">{tradeButton}</div>
              </div>
            </div>
          )}
        </section>
        <MarketPositionsPanel
          key={`${pluginId}:${status?.engine}`}
          pluginId={pluginId}
          engine={status?.engine}
          quotes={quotes}
          onNavigate={navigateChart}
          hiddenStrategyIds={strategyVisibility.hiddenStrategyIds}
          onStrategyVisibleChange={strategyVisibility.setVisible}
          onMonitorChange={hints.change}
          onEditParameters={setParameterMonitor}
          onRemove={removeMonitor}
          busy={!!hints.busy}
          positionsRevision={positionsRevision}
          marketOverview={
            item ? (
              <div aria-label="行情概览与盘口">
                <dl
                  aria-label="行情概览"
                  className="grid grid-cols-2 gap-x-4 gap-y-4 border-b p-4 text-xs sm:grid-cols-3 xl:grid-cols-2"
                >
                  {[
                    [
                      crypto ? '24 小时开盘' : '今开',
                      price(currentQuote?.open, item.priceTick),
                    ],
                    [
                      crypto ? '24 小时最高' : '最高',
                      price(currentQuote?.high, item.priceTick),
                    ],
                    [
                      crypto ? '24 小时最低' : '最低',
                      price(currentQuote?.low, item.priceTick),
                    ],
                    ...(crypto
                      ? []
                      : [
                          [
                            '昨收',
                            price(currentQuote?.preClose, item.priceTick),
                          ],
                        ]),
                    [
                      crypto ? '24 小时成交量' : '成交量',
                      quantity(currentQuote?.volume),
                    ],
                    crypto
                      ? [
                          '24 小时成交额（USDT）',
                          quantity(currentQuote?.amount),
                        ]
                      : ['持仓量', quantity(currentQuote?.openInterest)],
                  ].map(([label, value]) => (
                    <div key={label} className="min-w-0">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="mt-1 break-all font-medium tabular-nums">
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
                <OrderBookPanel
                  book={orderBooks.find((book) => book.symbol === selected)}
                  symbol={selected}
                  priceTick={item.priceTick}
                />
              </div>
            ) : undefined
          }
        />
      </div>
      <PaperTradingSection
        pluginId={pluginId}
        engine={status?.engine === 'binance' ? engines[0] : status?.engine}
        ticket={paperTicket}
        marketSymbol={marketSymbol || selected}
        onTicketChange={changePaperTicket}
        onChartFillsChange={setPaperFills}
        busy={paperBusy}
        onBusy={setPaperBusy}
      />
      {parameterMonitor && (
        <MonitorParametersDialog
          key={parameterMonitor.id}
          pluginId={pluginId}
          item={parameterMonitor}
          busy={!!hints.busy}
          onClose={() => setParameterMonitor(undefined)}
          onSave={async (
            parameter_overrides,
            revision,
            recalculate,
            fillSettings,
          ) => {
            const next = await hints.change(
              { ...parameterMonitor, revision },
              {
                parameter_overrides,
                ...fillSettings,
                ...(recalculate && { recalculate }),
              },
            );
            if (!next) return;
            if (next.id !== parameterMonitor.id) {
              setPositionsRevision((value) => value + 1);
              if (chartTarget?.monitor === parameterMonitor.id)
                navigateChart({ ...chartTarget, monitor: next.id }, true);
            }
            setParameterMonitor(undefined);
          }}
        />
      )}
      <Dialog open={searchOpen} onOpenChange={setSearchOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>搜索行情</DialogTitle>
            <DialogDescription>
              点击标的查看行情，点击「加入自选」可持续关注。
            </DialogDescription>
          </DialogHeader>
          <div className="relative">
            <Search className="absolute top-3 left-3 size-4 text-muted-foreground" />
            <Input
              autoFocus
              aria-label="行情代码或名称"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={
                engines.includes('binance')
                  ? '000852 / IM主连 / BTC / ETH'
                  : '000852 / IM2610 / IM主连'
              }
              className="pl-9"
            />
          </div>
          <div className="flex flex-wrap gap-1" aria-label="行情分类">
            {(
              [
                'all',
                'stock',
                'future',
                'option',
                'continuous',
                'crypto',
              ] as const
            )
              .filter(
                (value) => value !== 'crypto' || engines.includes('binance'),
              )
              .map((value) => (
                <Button
                  key={value}
                  size="sm"
                  variant={kind === value ? 'secondary' : 'ghost'}
                  aria-pressed={kind === value}
                  onClick={() => setKind(value)}
                >
                  {value === 'all' ? '全部' : KIND_LABELS[value]}
                </Button>
              ))}
          </div>
          <ScrollArea className="h-[340px]">
            {search.loading ? (
              <p
                role="status"
                className="p-6 text-center text-sm text-muted-foreground"
              >
                正在搜索…
              </p>
            ) : search.error && !search.items.length ? (
              <div role="alert" className="p-6 text-center">
                <p className="text-sm text-destructive">搜索失败，请重试</p>
                <Button variant="ghost" onClick={search.retry}>
                  重试搜索
                </Button>
              </div>
            ) : search.items.length ? (
              search.items.map((entry) => (
                <div
                  key={entry.symbol}
                  className="flex items-center justify-between gap-3 border-b px-1 py-3"
                >
                  <a
                    className="min-w-0 flex-1 rounded-sm py-1 hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
                    href={marketPageUrl({ symbol: entry.symbol })}
                    aria-label={`查看 ${entry.symbol} 行情`}
                    onClick={(event) => {
                      if (
                        event.button !== 0 ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey
                      )
                        return;
                      event.preventDefault();
                      setSearchOpen(false);
                      selectSymbol(entry.symbol);
                    }}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{entry.name}</span>
                      <Badge variant="outline">{KIND_LABELS[entry.kind]}</Badge>
                      {entry.expired && <Badge variant="outline">已到期</Badge>}
                      {entry.localHistory && (
                        <Badge variant="secondary">本地 K 线可用</Badge>
                      )}
                    </div>
                    <p className="mt-1 font-mono text-xs text-muted-foreground">
                      {entry.symbol}
                    </p>
                  </a>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      !!busy ||
                      list.some((item) => item.symbol === entry.symbol)
                    }
                    onClick={() => void mutate(entry.symbol, 'add')}
                  >
                    {busy === entry.symbol
                      ? '添加中…'
                      : list.some((item) => item.symbol === entry.symbol)
                        ? '已添加'
                        : '加入自选'}
                  </Button>
                </div>
              ))
            ) : (
              <div className="space-y-2 p-8 text-center">
                <p className="text-sm">没有匹配的标的</p>
                <p className="text-xs leading-5 text-muted-foreground">
                  {status?.catalogCount
                    ? '试试完整代码或切换分类。已到期合约可通过本地历史查找。'
                    : '合约目录尚未就绪，请检查引擎配置、账号权限与连接状态。'}
                </p>
              </div>
            )}
            {search.nextCursor && (
              <Button
                size="sm"
                variant="ghost"
                className="w-full"
                onClick={() => void search.loadMore()}
                disabled={search.loadingMore}
              >
                {search.error
                  ? '加载失败，重试'
                  : search.loadingMore
                    ? '加载中…'
                    : '加载更多标的'}
              </Button>
            )}
          </ScrollArea>
        </DialogContent>
      </Dialog>
    </div>
  );
}
