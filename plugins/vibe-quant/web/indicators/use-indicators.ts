import { INDICATOR_STORAGE_KEY, parsePreferences } from './preferences';
import type { IndicatorParameters } from './types';
import { useSymbolSetting } from './use-symbol-setting';

export function useIndicators(symbol: string) {
  const [preferences, setPreferences] = useSymbolSetting(
    symbol,
    INDICATOR_STORAGE_KEY,
    parsePreferences,
  );

  function setVisible(id: string, visible: boolean) {
    setPreferences((current) => ({
      ...current,
      [id]: { ...current[id], visible },
    }));
  }
  function setParameters(id: string, parameters: IndicatorParameters) {
    setPreferences((current) => ({
      ...current,
      [id]: { ...current[id], parameters },
    }));
  }
  return { preferences, setVisible, setParameters };
}
