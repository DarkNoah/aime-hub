import { useEffect, useState } from 'react';
import { toast } from 'sonner';

// Keep edits available across chart remounts when browser storage is full or blocked.
const unsaved = new Map<string, string>();

function readSetting(key: string, legacyKey: string) {
  const pending = unsaved.get(key);
  if (pending !== undefined) return pending;
  try {
    return localStorage.getItem(key) ?? localStorage.getItem(legacyKey);
  } catch {
    return null;
  }
}

/** The chart workspace remounts for each symbol. Its periods share the same key. */
export function useSymbolSetting<T>(
  symbol: string,
  legacyKey: string,
  parse: (raw: string | null) => T,
) {
  const key = `${legacyKey}:${encodeURIComponent(symbol)}`;
  const [value, setValue] = useState(() => parse(readSetting(key, legacyKey)));

  useEffect(() => {
    function reload(event: StorageEvent) {
      if (event.key === key || event.key === legacyKey || event.key === null)
        setValue(parse(readSetting(key, legacyKey)));
    }
    window.addEventListener('storage', reload);
    return () => window.removeEventListener('storage', reload);
  }, [key, legacyKey, parse]);

  function update(change: (current: T) => T) {
    const next = change(parse(readSetting(key, legacyKey)));
    setValue(next);
    const raw = JSON.stringify(next);
    try {
      localStorage.setItem(key, raw);
      unsaved.delete(key);
    } catch {
      unsaved.set(key, raw);
      toast.error('浏览器未能保存指标设置，本次修改仅在当前页面生效', {
        id: 'indicator-storage-error',
      });
    }
  }
  return [value, update] as const;
}
