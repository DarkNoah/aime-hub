import { useCallback, useEffect, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import { Button } from '@app/plugin-ui';
import { toast } from 'sonner';
import type { Engine } from '../../shared';
import {
  availablePaperCash,
  isPerpetual,
  type PaperAccount,
  type PaperFill,
  type PaperRecordsPage,
} from '../../paper-trading';
import { PositionSubscription, usePaperMarks } from './quotes';
import { OrderTicket, type PaperOrderTarget } from './order-ticket';
import { RegisteredStrategies } from './registered-strategies';
import { DemoWalletPanel } from './demo-wallet';
import { PaperRecords } from './records';

export function TradingPanel({
  pluginId,
  account,
  engine,
  target,
  busy,
  onTargetChange,
  marketSymbol,
  onBusy,
  showMarkers,
  onChartFillsChange,
}: {
  pluginId: string;
  account: PaperAccount;
  engine?: Engine;
  target: PaperOrderTarget | null;
  busy: boolean;
  onTargetChange: (target: PaperOrderTarget | null) => void;
  marketSymbol: string;
  onBusy: (value: boolean) => void;
  showMarkers: boolean;
  onChartFillsChange: (fills: PaperFill[] | undefined) => void;
}) {
  const [data, setData] = useState<PaperRecordsPage>();
  const [paging, setPaging] = useState<{ page: number; through?: number }>({
    page: 1,
  });
  const [orderId, setOrderId] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [readFailed, setReadFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const path = '/paper-trading/groups/' + account.id;
  useEffect(() => {
    if (!showMarkers) return;
    const abort = new AbortController();
    void pluginRequest<PaperFill[]>(pluginId, path, { signal: abort.signal })
      .then((fills) => {
        if (!abort.signal.aborted) onChartFillsChange(fills);
      })
      .catch(() => {
        if (!abort.signal.aborted) toast.error('读取 K 线成交点位失败');
      });
    return () => {
      abort.abort();
      onChartFillsChange(undefined);
    };
  }, [showMarkers, pluginId, path, revision, onChartFillsChange]);
  useEffect(() => {
    const abort = new AbortController();
    setReadFailed(false);
    setLoading(true);
    const query = new URLSearchParams({ page: String(paging.page) });
    if (paging.through) query.set('through', String(paging.through));
    if (orderId) query.set('orderId', orderId);
    void pluginRequest<PaperRecordsPage>(pluginId, path + '/records?' + query, {
      signal: abort.signal,
    })
      .then((result) => {
        if (abort.signal.aborted) return;
        setData(result);
        setLoading(false);
        if (result.page !== paging.page) setPaging({ page: result.page });
      })
      .catch(() => {
        if (!abort.signal.aborted) setReadFailed(true);
      });
    return () => abort.abort();
  }, [pluginId, path, revision, paging, orderId]);
  useEffect(() => {
    const refresh = () => setRevision((r) => r + 1);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  const ledger = data?.ledger;
  const availableCash = ledger
    ? availablePaperCash(account.settings.initialCapital, ledger)
    : 0;
  const activeSymbol = target?.symbol ?? '';
  const held = [
    ...new Set(
      (ledger?.positions ?? [])
        .filter((p) => p.entry.engine === engine)
        .map((p) => p.entry.symbol),
    ),
  ];
  const snapshot = usePaperMarks(
    pluginId,
    engine,
    [activeSymbol, ...held],
    account.settings.execution === 'binance-demo' &&
      !target?.entryId &&
      isPerpetual(activeSymbol)
      ? activeSymbol
      : undefined,
  );

  const reload = useCallback(() => setRevision((r) => r + 1), []);
  function refreshAfterOrder(pendingId?: string) {
    setOrderId(pendingId);
    setLoading(true);
    reload();
  }
  return (
    <div className="flex min-w-0 flex-col gap-4 @2xl/paper:flex-row @2xl/paper:items-start">
      {engine &&
        account.settings.accountType !== 'crypto' &&
        held
          .filter((s) => s !== activeSymbol)
          .map((s) => (
            <PositionSubscription
              key={s}
              pluginId={pluginId}
              engine={engine}
              symbol={s}
            />
          ))}

      <div className="grid min-w-0 gap-3 empty:hidden @2xl/paper:flex-[2]">
        <RegisteredStrategies
          pluginId={pluginId}
          path={path}
          onFillsChanged={reload}
        />
        {target && (
          <OrderTicket
            key={JSON.stringify([target.symbol, target.entryId])}
            target={target}
            marketSymbol={marketSymbol}
            pluginId={pluginId}
            account={account}
            availableCash={availableCash}
            engine={engine}
            closing={ledger?.positions.find(
              (p) => p.entry.id === target.entryId,
            )}
            mark={snapshot?.marks.get(activeSymbol)}
            quoteFailed={snapshot?.failed}
            ready={!!data && !readFailed && !loading}
            confirmedOrderId={data?.confirmedOrderId}
            busy={busy}
            onBusy={onBusy}
            onChange={onTargetChange}
            onReload={refreshAfterOrder}
          />
        )}
      </div>
      <div className="min-w-0 @2xl/paper:flex-[3]">
        {account.settings.execution === 'binance-demo' && (
          <DemoWalletPanel
            pluginId={pluginId}
            path={path}
            revision={revision}
          />
        )}
        {readFailed ? (
          <div role="alert" className="flex items-center gap-2 text-sm">
            读取账户记录失败
            <Button
              size="sm"
              variant="outline"
              onClick={() => setRevision((r) => r + 1)}
            >
              重试
            </Button>
          </div>
        ) : data ? (
          <PaperRecords
            data={data}
            loading={loading}
            onPageChange={(page) =>
              setPaging({ page, through: page > 1 ? data.total : undefined })
            }
            availableCash={availableCash}
            settings={account.settings}
            engine={engine}
            marks={snapshot?.marks}
            busy={busy}
            onClosePosition={(p) =>
              onTargetChange({ symbol: p.entry.symbol, entryId: p.entry.id })
            }
          />
        ) : (
          <p role="status" className="text-sm">
            正在读取交易记录…
          </p>
        )}
      </div>
    </div>
  );
}
