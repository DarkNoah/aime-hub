import { useEffect, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import type { GexResult } from '../../../../gex';
import { indexOptionFamily } from '../../../../option-families';
import { useMarketView } from '../../../use-market-view';

export interface GexSource {
  pluginId: string;
  symbol: string;
  live: boolean;
}
const loading: GexResult = { message: '正在读取期权链…' };
export function useGex(
  source: GexSource | undefined,
  end: number | undefined,
  scope: string,
  historical: boolean,
) {
  const { pluginId = '', symbol = '' } = source ?? {};
  const family = indexOptionFamily(symbol);
  useMarketView(
    pluginId,
    family?.future && source?.live && !historical ? family.underlying : '',
    0,
  );
  const key =
    symbol && end !== undefined
      ? [pluginId, symbol, end, scope, historical].join(':')
      : '';
  const [loaded, setLoaded] = useState<{ key: string; data: GexResult }>();
  useEffect(() => {
    if (!key || end === undefined) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      let retry = false;
      let frozen = false;
      try {
        const asOf = Math.floor(Math.min(end!, Date.now() / 1000) / 60) * 60;
        const query = new URLSearchParams({
          symbol,
          scope,
          asOf: String(asOf),
        });
        const data = await pluginRequest<GexResult>(pluginId, '/gex?' + query, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          setLoaded({ key, data });
          if (
            'snapshot' in data &&
            !data.snapshot.currency &&
            Date.now() / 1000 - data.snapshot.asOf > 300
          )
            frozen = true;
        }
      } catch {
        if (controller.signal.aborted) return;
        retry = true;
        setLoaded({ key, data: { message: 'GEX 读取失败，正在重试。' } });
      }
      if (
        !controller.signal.aborted &&
        (retry || (!historical && end! >= Date.now() / 1000 - 120))
      )
        timer = setTimeout(
          () => void refresh(),
          frozen ? 300_000 : document.hidden ? 60000 : 15000,
        );
    }
    timer = setTimeout(() => void refresh(), 120);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, pluginId, symbol, end, scope, historical]);
  return key ? (loaded?.key === key ? loaded.data : loading) : undefined;
}
