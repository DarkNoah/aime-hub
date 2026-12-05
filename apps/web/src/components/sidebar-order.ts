import { useMemo, useSyncExternalStore } from 'react';

export type SidebarOrderItem = { id: string; name: string; pinned?: boolean };

// Prefer the saved order within each pin group. New entries keep their feed order.
export function orderSidebarItems<T extends SidebarOrderItem>(
  items: T[],
  order: string[],
) {
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...items].sort(
    (a, b) =>
      Number(!!b.pinned) - Number(!!a.pinned) ||
      (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length),
  );
}

function parseOrder(raw: string | null): string[] {
  try {
    const value: unknown = JSON.parse(raw ?? '[]');
    if (Array.isArray(value))
      return [
        ...new Set(value.filter((id): id is string => typeof id === 'string')),
      ];
  } catch {
    // A damaged preference falls back to the navigation feed.
  }
  return [];
}

const changed = 'sidebar-order-change';
const sessionOnly = new Map<string, string>();

function subscribe(listener: () => void) {
  window.addEventListener('storage', listener);
  window.addEventListener(changed, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(changed, listener);
  };
}

export function useSidebarOrder(userId: string, list: 'sections' | 'projects') {
  const key = `sidebar-order:v1:${list}:${userId}`;
  function read() {
    try {
      return sessionOnly.get(key) ?? window.localStorage.getItem(key);
    } catch {
      return sessionOnly.get(key) ?? null;
    }
  }
  const raw = useSyncExternalStore(subscribe, read, () => null);
  const order = useMemo(() => parseOrder(raw), [raw]);
  function move(visible: SidebarOrderItem[], from: string, to: string) {
    // Keep positions belonging to unloaded projects and temporarily disabled plugins.
    const next = [
      ...new Set([...parseOrder(read()), ...visible.map((item) => item.id)]),
    ];
    const target = next.indexOf(to);
    next.splice(next.indexOf(from), 1);
    next.splice(target, 0, from);
    const value = JSON.stringify(next);
    try {
      window.localStorage.setItem(key, value);
      sessionOnly.delete(key);
    } catch {
      sessionOnly.set(key, value);
    }
    window.dispatchEvent(new Event(changed));
  }
  return { order, move };
}
