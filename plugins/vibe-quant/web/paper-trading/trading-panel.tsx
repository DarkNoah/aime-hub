import { useEffect, useMemo, useRef, useState } from 'react';
import { randomUUID } from '@aime/shared/uuid';
import { pluginRequest, PluginRequestError } from '@app/plugin-sdk/web';
import { Badge, Button, Input, Label } from '@app/plugin-ui';
import { toast } from 'sonner';
import type { Engine } from '../../shared';
import {
  executionPrice,
  paperLedger,
  paperTradable,
  shanghaiDay,
  type PaperFill,
  type PaperPosition,
  type PaperSide,
} from '../../paper-trading';
import { InstrumentInput } from '../components/instrument-input';
import { dateTime } from '../strategies/format';
import { useMarketView } from '../use-market-view';
import { PositionSubscription, usePaperMarks } from './quotes';
import { PaperRecords, priceText, unit } from './records';

const messages: Record<string, string> = {
  PAPER_QUOTE_UNAVAILABLE: '当前合约暂无可成交的实时报价',
  PAPER_POSITION_CHANGED: '可离场数量已变化，请核对最新持仓',
  PAPER_MULTIPLIER_MISSING: '合约乘数尚未同步',
  PAPER_STOCK_T1: '当日买入的股票须在后续交易日卖出',
  PAPER_ENGINE_CHANGED: '行情源已切换，请重新打开交易单',
  PAPER_GROUP_MISSING: '交易分组不存在或无权访问',
  PAPER_UNTRADEABLE: '请选择可交易的股票、期货或期权合约',
  PAPER_INVALID_ORDER: '请核对交易方向和数量',
};
const emptyFills: PaperFill[] = [];

export function TradingPanel({
  pluginId,
  groupId,
  engine,
  initialSymbol,
  marketSymbol,
  onBusy,
}: {
  pluginId: string;
  groupId: string;
  engine?: Engine;
  initialSymbol: string;
  marketSymbol: string;
  onBusy: (value: boolean) => void;
}) {
  const [fills, setFills] = useState<PaperFill[]>();
  const [readFailed, setReadFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [symbol, setSymbol] = useState(initialSymbol);
  const [picking, setPicking] = useState(!initialSymbol);
  const [search, setSearch] = useState('');
  const [closeId, setCloseId] = useState('');
  const [side, setSide] = useState<PaperSide>('long');
  const [quantity, setQuantity] = useState<string>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const attempt = useRef<{ payload: string; id: string } | undefined>(
    undefined,
  );
  const ticket = useRef<HTMLDivElement>(null);
  const path = '/paper-trading/groups/' + groupId;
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
  const closing = ledger.positions.find((p) => p.entry.id === closeId);
  const activeSymbol = picking || !engine ? '' : symbol;
  const view = useMarketView(pluginId, activeSymbol, 0, engine);
  const item = view?.view?.instrument;
  const held = [
    ...new Set(
      ledger.positions
        .filter((p) => p.entry.engine === engine)
        .map((p) => p.entry.symbol),
    ),
  ];
  const snapshot = usePaperMarks(pluginId, engine, [activeSymbol, ...held]);
  const mark = snapshot?.marks.get(activeSymbol);
  const stock = item?.kind === 'stock';
  const step = stock ? 100 : 1;
  const size = quantity === undefined ? step : Number(quantity);
  const now = Date.now() / 1000;
  const price = executionPrice(mark, side, !!closing, now);
  const multiplier =
    closing?.entry.multiplier ?? (stock ? 1 : item?.volumeMultiple);
  function orderIssue() {
    if (!engine) return '等待行情引擎连接';
    if (!activeSymbol) return '请选择交易标的';
    if (view?.error) return '行情连接失败，正在重试';
    if (!item) return '正在读取合约…';
    if (view?.view?.mode === 'history') return '此标的仅有历史行情';
    if (!paperTradable(item)) return '请选择实际合约或股票';
    if (view?.view?.mode === 'limit') return '实时订阅名额已满';
    if (!multiplier) return '等待合约乘数同步';
    if (closeId && !closing) return '该笔持仓已平仓';
    if (closing && stock && shanghaiDay(now) <= shanghaiDay(closing.entry.time))
      return '股票当日买入，下一交易日起可卖出';
    if (snapshot?.failed) return '读取行情失败，正在重试';
    if (price === null) return '等待可成交的实时报价';
    if (
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > 2147483647 ||
      size % step !== 0 ||
      (closing && size > closing.remaining)
    )
      return '请核对交易数量';
    return '';
  }
  const blocked = orderIssue();
  function choose(next: string, position?: PaperPosition) {
    setSymbol(next);
    setPicking(!next);
    setSearch('');
    setCloseId(position?.entry.id ?? '');
    setSide(position?.entry.side ?? 'long');
    setQuantity(position ? String(position.remaining) : undefined);
    ticket.current?.scrollIntoView({ block: 'nearest' });
  }
  async function submit() {
    if (pending.current || blocked || !fills || readFailed) return;
    pending.current = true;
    setBusy(true);
    onBusy(true);
    const order = {
      engine,
      symbol: activeSymbol,
      quantity: size,
      side,
      entryId: closing?.entry.id,
    };
    const payload = JSON.stringify(order);
    if (attempt.current?.payload !== payload)
      attempt.current = { payload, id: randomUUID() };
    try {
      const fill = await pluginRequest<PaperFill>(pluginId, path + '/orders', {
        method: 'POST',
        body: JSON.stringify({
          ...order,
          id: attempt.current.id,
        }),
      });
      attempt.current = undefined;
      setFills((previous) =>
        previous?.some((f) => f.id === fill.id)
          ? previous
          : [...(previous ?? []), fill],
      );
      setRevision((r) => r + 1);
      if (closing) choose(activeSymbol);
      toast.success(
        `已模拟成交 ${fill.symbol} · ${fill.quantity} ${unit(fill.kind)} · ${priceText(fill.price)}`,
      );
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (error instanceof PluginRequestError && messages[code])
        attempt.current = undefined;
      toast.error(
        messages[code] ?? '成交状态待核实，请查看成交记录或重试同一笔交易',
      );
      setRevision((r) => r + 1);
    } finally {
      pending.current = false;
      setBusy(false);
      onBusy(false);
    }
  }
  return (
    <div className="space-y-4">
      {engine &&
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
      <div ref={ticket} className="space-y-3 rounded-lg border p-3 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-medium">{closing ? '持仓离场' : '模拟下单'}</h3>
          <div className="flex min-w-0 flex-wrap gap-1">
            {marketSymbol &&
              (picking || symbol !== marketSymbol || closing) && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => choose(marketSymbol)}
                >
                  返回 {marketSymbol}
                </Button>
              )}
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setPicking(true);
                setSearch('');
                setCloseId('');
              }}
            >
              选择标的
            </Button>
          </div>
        </div>
        {picking ? (
          <InstrumentInput
            pluginId={pluginId}
            value={search}
            trading
            label="搜索股票或合约"
            onChange={setSearch}
            onSelect={(i) => choose(i.symbol)}
          />
        ) : (
          <>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <strong className="break-all font-mono">{symbol}</strong>
                <p className="text-xs text-muted-foreground">{item?.name}</p>
              </div>
              <div className="text-right">
                <span className="mr-2 text-xs text-muted-foreground">
                  最新价
                </span>
                <strong className="text-xl tabular-nums">
                  {priceText(mark?.price)}
                </strong>
                <p className="text-xs text-muted-foreground">
                  {dateTime(mark?.time)}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {item && (
                <Badge variant="secondary">
                  {stock
                    ? '股票 · T+1'
                    : item.kind === 'option'
                      ? '期权'
                      : '期货'}
                </Badge>
              )}
              {!!multiplier && !stock && <span>每手乘数 {multiplier}</span>}
              {closing && (
                <span>
                  剩余 {closing.remaining} {unit(closing.entry.kind)} · 开仓价{' '}
                  {priceText(closing.entry.price)}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-end gap-3">
              {!closing && item?.kind === 'future' && (
                <div className="flex gap-1">
                  {(['long', 'short'] as const).map((s) => (
                    <Button
                      size="sm"
                      key={s}
                      aria-pressed={side === s}
                      variant={side === s ? 'secondary' : 'outline'}
                      disabled={busy}
                      onClick={() => setSide(s)}
                    >
                      {s === 'long' ? '做多' : '做空'}
                    </Button>
                  ))}
                </div>
              )}
              <div className="grid gap-1.5">
                <Label htmlFor="paper-size">
                  {closing ? '离场数量' : '开仓数量'}（{stock ? '股' : '手'}）
                </Label>
                <Input
                  id="paper-size"
                  type="number"
                  className="w-28"
                  min={step}
                  step={step}
                  max={closing?.remaining}
                  value={quantity ?? step}
                  disabled={busy}
                  onChange={(e) => setQuantity(e.target.value)}
                />
              </div>
              <Button
                disabled={!!blocked || !fills || readFailed || busy}
                onClick={() => void submit()}
              >
                {busy
                  ? '成交中…'
                  : closing
                    ? stock || item?.kind === 'option'
                      ? '卖出离场'
                      : side === 'long'
                        ? '卖出平多'
                        : '买入平空'
                    : stock || item?.kind === 'option'
                      ? '买入'
                      : side === 'long'
                        ? '买入开多'
                        : '卖出开空'}
              </Button>
            </div>
            <p role="status" className="text-xs text-muted-foreground">
              {blocked ||
                (engine === 'tdx'
                  ? '按实时对手价模拟成交'
                  : '按提交时的最新价模拟成交')}
              {!blocked && ' · 参考成交价 ' + priceText(price)}
            </p>
          </>
        )}
      </div>
      {readFailed ? (
        <div role="alert" className="flex items-center gap-2 text-sm">
          读取分组记录失败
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
          engine={engine}
          marks={snapshot?.marks}
          busy={busy}
          onClosePosition={(p) => choose(p.entry.symbol, p)}
        />
      ) : (
        <p role="status" className="text-sm">
          正在读取交易记录…
        </p>
      )}
    </div>
  );
}
