import { useCallback, useEffect, useMemo, useState } from 'react';
import { pluginRequest } from '@app/plugin-sdk/web';
import { Button } from '@app/plugin-ui';
import type { Engine } from '../../shared';
import {
  availablePaperCash,
  isPerpetual,
  paperLedger,
  type PaperAccount,
  type PaperFill,
} from '../../paper-trading';
import { PositionSubscription, usePaperMarks } from './quotes';
import { OrderTicket, type PaperOrderTarget } from './order-ticket';
import { RegisteredStrategies } from './registered-strategies';
import { DemoWalletPanel } from './demo-wallet';
import { PaperRecords } from './records';
const emptyFills: PaperFill[] = [];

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
  const [fills, setFills] = useState<PaperFill[]>();
  const [readFailed, setReadFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!showMarkers || readFailed || !fills) return;
    onChartFillsChange(fills);
    return () => onChartFillsChange(undefined);
  }, [showMarkers, readFailed, fills, onChartFillsChange]);
  const path = '/paper-trading/groups/' + account.id;
  useEffect(() => {
    const abort = new AbortController();
    setReadFailed(false);
    void pluginRequest<PaperFill[]>(pluginId, path, { signal: abort.signal })
      .then((rows) => {
        if (!abort.signal.aborted) setFills(rows);
      })
      .catch(() => {
        if (!abort.signal.aborted) setReadFailed(true);
      });
    return () => abort.abort();
  }, [pluginId, path, revision]);
  useEffect(() => {
    const refresh = () => setRevision((r) => r + 1);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  const ledger = useMemo(() => paperLedger(fills ?? emptyFills), [fills]);
  const availableCash = availablePaperCash(
    account.settings.initialCapital,
    ledger,
  );
  const activeSymbol = target?.symbol ?? '';
  const held = [
    ...new Set(
      ledger.positions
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
  function recordFill(fill: PaperFill) {
    setFills((previous) => {
      if (!previous || previous.some((f) => f.id === fill.id)) return previous;
      if (fill.allocations) {
        const known = new Set(previous.map((f) => f.id));
        // A FIFO sale can include an opening fill from another window.
        if (fill.allocations.some((match) => !known.has(match.entryId)))
          return previous;
      }
      return [...previous, fill];
    });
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
            closing={ledger.positions.find(
              (p) => p.entry.id === target.entryId,
            )}
            mark={snapshot?.marks.get(activeSymbol)}
            quoteFailed={snapshot?.failed}
            fills={readFailed ? undefined : fills}
            busy={busy}
            onBusy={onBusy}
            onChange={onTargetChange}
            onFill={recordFill}
            onReload={reload}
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
        ) : fills ? (
          <PaperRecords
            fills={fills}
            ledger={ledger}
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
