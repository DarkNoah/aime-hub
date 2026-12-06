import { useEffect, useRef, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import { toast } from 'sonner';
import type {
  MarketStrategyHint,
  MonitorFillSettings,
  SignalMonitor,
} from '../../signal-types';
import { errorText } from '../strategies/format';

export function useStrategyHints(
  pluginId: string,
  symbol: string,
  engine?: string,
  from?: number,
  to?: number,
) {
  const key = `${engine}:${symbol}`;
  const [state, setState] = useState<{
    key: string;
    items: MarketStrategyHint[];
  }>({ key: '', items: [] });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [loading, setLoading] = useState(false);
  const revision = useRef(0);
  const pending = useRef(false);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setError('');
    if (!symbol || !engine) return;
    setLoading(true);
    const poll = async () => {
      const started = revision.current;
      try {
        const items = await pluginRequest<MarketStrategyHint[]>(
          pluginId,
          `/strategies/monitors?symbol=${encodeURIComponent(symbol)}${from !== undefined && to !== undefined ? `&from=${from}&to=${to}` : ''}`,
          { signal: abort.signal },
        );
        if (abort.signal.aborted) return;
        if (started === revision.current && !pending.current)
          setState((old) => {
            if (
              old.key === key &&
              JSON.stringify(old.items) === JSON.stringify(items)
            )
              return old;
            return { key, items };
          });
        setError('');
      } catch (error) {
        if (!abort.signal.aborted) setError(errorText(error));
      } finally {
        if (!abort.signal.aborted) {
          setLoading(false);
          timer = setTimeout(poll, document.hidden ? 10000 : 2000);
        }
      }
    };
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [pluginId, symbol, engine, key, from, to]);
  function add(item: MarketStrategyHint) {
    revision.current++;
    setState((old) => ({
      key,
      items: [
        item,
        ...(old.key === key ? old.items : []).filter(
          (row) => row.id !== item.id,
        ),
      ],
    }));
  }
  async function change(
    item: SignalMonitor,
    patch: Partial<
      Pick<SignalMonitor, 'enabled' | 'notifications_enabled' | 'notifications'>
    > &
      Partial<MonitorFillSettings> & {
        deleted?: boolean;
        paper_trading_enabled?: boolean;
        paper_account_id?: string;
        parameter_overrides?: Record<string, unknown>;
        recalculate?: boolean;
      },
  ) {
    if (pending.current) return false;
    pending.current = true;
    revision.current++;
    setBusy(item.id);
    try {
      const next = await pluginRequest<SignalMonitor>(
        pluginId,
        `/strategies/monitors/${item.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ revision: item.revision, ...patch }),
        },
      );
      setState((old) =>
        old.key !== key
          ? old
          : {
              key,
              items: patch.deleted
                ? old.items.filter((row) => row.id !== item.id)
                : old.items.map((row) =>
                    row.id === item.id
                      ? {
                          ...row,
                          ...next,
                          ...(next.id !== row.id && {
                            signals: [],
                            trades: [],
                            trades_truncated: false,
                            overlay: { updated_at: null, levels: [] },
                          }),
                          notifications:
                            next.notifications ?? row.notifications,
                        }
                      : row,
                  ),
            },
      );
      if (patch.paper_trading_enabled !== undefined) {
        toast.success(
          patch.paper_trading_enabled
            ? `已开启模拟交易 · ${next.config.paper_account_name}`
            : '已关闭自动开平仓，已有模拟持仓可在「模拟交易」中管理',
        );
        return next;
      }
      toast.success(
        patch.deleted
          ? item.config.paper_account_id
            ? '已停止自动模拟交易，已有模拟持仓可在「模拟交易」中管理'
            : '已移除策略提示并清除历史记录'
          : next.id !== item.id
            ? next.enabled
              ? '参数已更新，已提交历史重算'
              : '参数已更新，启用计算后将重新计算历史'
            : '策略提示已更新',
      );
      return next;
    } catch (error) {
      toast.error(errorText(error));
      return false;
    } finally {
      pending.current = false;
      revision.current++;
      setBusy('');
    }
  }
  return {
    items: state.key === key ? state.items : [],
    error,
    busy,
    loading,
    add,
    change,
  };
}
