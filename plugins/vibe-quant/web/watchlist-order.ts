import { useMemo, useSyncExternalStore } from 'react';
import type { Instrument, InstrumentKind } from '../shared.js';

export type WatchlistCategory = 'stock' | 'future' | 'crypto';
export type WatchlistFilter = 'all' | WatchlistCategory;
export type WatchlistOrder = Record<WatchlistCategory, string[]>;

export interface WatchlistCategoryMeta {
  id: WatchlistCategory;
  label: string;
  searchKind: InstrumentKind;
}

export const WATCHLIST_CATEGORIES: readonly WatchlistCategoryMeta[] = [
  { id: 'stock', label: '股票', searchKind: 'stock' },
  { id: 'future', label: '期货', searchKind: 'future' },
  { id: 'crypto', label: '加密', searchKind: 'crypto' },
];

export const WATCHLIST_ORDER_KEY_PREFIX = 'vibe-quant:watchlist-order:v1';
export const WATCHLIST_COLLAPSED_KEY_PREFIX =
  'vibe-quant:watchlist-collapsed:v1';

const CATEGORY_IDS = new Set<WatchlistCategory>(['stock', 'future', 'crypto']);

export function watchlistCategory(
  item: Pick<Instrument, 'kind'>,
): WatchlistCategory {
  if (item.kind === 'stock') return 'stock';
  if (item.kind === 'crypto') return 'crypto';
  return 'future';
}

function emptyOrder(): WatchlistOrder {
  return { stock: [], future: [], crypto: [] };
}

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.filter(
        (entry): entry is string => typeof entry === 'string' && entry !== '',
      ),
    ),
  ];
}

export function parseWatchlistOrder(raw: string | null): WatchlistOrder {
  if (!raw) return emptyOrder();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return emptyOrder();
    const record = parsed as Record<string, unknown>;
    return {
      stock: uniqueStrings(record.stock),
      future: uniqueStrings(record.future),
      crypto: uniqueStrings(record.crypto),
    };
  } catch {
    return emptyOrder();
  }
}

export function orderWatchlistCategory<T extends Pick<Instrument, 'symbol'>>(
  items: readonly T[],
  order: readonly string[],
): T[] {
  if (items.length <= 1 || order.length === 0) return [...items];
  const rank = new Map(order.map((symbol, index) => [symbol, index]));
  return items
    .map((item, index) => ({
      item,
      index,
      rank: rank.get(item.symbol) ?? order.length,
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item);
}

export interface WatchlistGroup<T> extends WatchlistCategoryMeta {
  items: T[];
}

export function groupWatchlist<T extends Pick<Instrument, 'symbol' | 'kind'>>(
  items: readonly T[],
  order: WatchlistOrder,
): WatchlistGroup<T>[] {
  const buckets: Record<WatchlistCategory, T[]> = {
    stock: [],
    future: [],
    crypto: [],
  };
  for (const item of items) {
    buckets[watchlistCategory(item)].push(item);
  }
  return WATCHLIST_CATEGORIES.map((category) => ({
    ...category,
    items: orderWatchlistCategory(buckets[category.id], order[category.id]),
  }));
}

export function reorderCategorySymbols(
  savedOrder: readonly string[],
  visibleSymbols: readonly string[],
  fromSymbol: string,
  toSymbol: string,
): string[] {
  if (
    fromSymbol === toSymbol ||
    !visibleSymbols.includes(fromSymbol) ||
    !visibleSymbols.includes(toSymbol)
  ) {
    return [...savedOrder];
  }
  // Keep positions for symbols that may be temporarily hidden or re-added later.
  const next = [...new Set([...savedOrder, ...visibleSymbols])];
  const fromIndex = next.indexOf(fromSymbol);
  const toIndex = next.indexOf(toSymbol);
  if (fromIndex < 0 || toIndex < 0) return [...savedOrder];
  next.splice(fromIndex, 1);
  next.splice(toIndex, 0, fromSymbol);
  return next;
}

export function parseCollapsedCategories(
  raw: string | null,
): WatchlistCategory[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [
      ...new Set(
        parsed.filter(
          (entry): entry is WatchlistCategory =>
            typeof entry === 'string' &&
            CATEGORY_IDS.has(entry as WatchlistCategory),
        ),
      ),
    ];
  } catch {
    return [];
  }
}

const ORDER_CHANGED_EVENT = 'vibe-quant-watchlist-order-change';
const COLLAPSED_CHANGED_EVENT = 'vibe-quant-watchlist-collapsed-change';
const sessionStore = new Map<string, string>();

function readStorage(key: string): string | null {
  try {
    return sessionStore.get(key) ?? window.localStorage.getItem(key);
  } catch {
    return sessionStore.get(key) ?? null;
  }
}

function writeStorage(key: string, value: string, eventName: string) {
  try {
    window.localStorage.setItem(key, value);
    sessionStore.delete(key);
  } catch {
    sessionStore.set(key, value);
  }
  window.dispatchEvent(new Event(eventName));
}

function subscribeStorage(eventName: string) {
  return (listener: () => void) => {
    window.addEventListener('storage', listener);
    window.addEventListener(eventName, listener);
    return () => {
      window.removeEventListener('storage', listener);
      window.removeEventListener(eventName, listener);
    };
  };
}

const subscribeOrder = subscribeStorage(ORDER_CHANGED_EVENT);
const subscribeCollapsed = subscribeStorage(COLLAPSED_CHANGED_EVENT);

export function useWatchlistOrder(pluginId: string) {
  const key = `${WATCHLIST_ORDER_KEY_PREFIX}:${pluginId}`;
  const raw = useSyncExternalStore(
    subscribeOrder,
    () => readStorage(key),
    () => null,
  );
  const order = useMemo(() => parseWatchlistOrder(raw), [raw]);

  function move(
    category: WatchlistCategory,
    visibleSymbols: readonly string[],
    fromSymbol: string,
    toSymbol: string,
  ) {
    const current = parseWatchlistOrder(readStorage(key));
    const nextCategoryOrder = reorderCategorySymbols(
      current[category],
      visibleSymbols,
      fromSymbol,
      toSymbol,
    );
    const next: WatchlistOrder = {
      ...current,
      [category]: nextCategoryOrder,
    };
    writeStorage(key, JSON.stringify(next), ORDER_CHANGED_EVENT);
  }

  return { order, move };
}

export function useWatchlistCollapsed(pluginId: string) {
  const key = `${WATCHLIST_COLLAPSED_KEY_PREFIX}:${pluginId}`;
  const raw = useSyncExternalStore(
    subscribeCollapsed,
    () => readStorage(key),
    () => null,
  );
  const collapsed = useMemo(
    () => new Set<WatchlistCategory>(parseCollapsedCategories(raw)),
    [raw],
  );

  function setCategoryCollapsed(
    category: WatchlistCategory,
    isCollapsed: boolean,
  ) {
    const current = new Set(parseCollapsedCategories(readStorage(key)));
    if (current.has(category) === isCollapsed) return;
    if (isCollapsed) current.add(category);
    else current.delete(category);
    writeStorage(key, JSON.stringify([...current]), COLLAPSED_CHANGED_EVENT);
  }

  function toggle(category: WatchlistCategory) {
    const current = new Set(parseCollapsedCategories(readStorage(key)));
    setCategoryCollapsed(category, !current.has(category));
  }

  function expand(category: WatchlistCategory) {
    setCategoryCollapsed(category, false);
  }

  return { collapsed, toggle, expand };
}
