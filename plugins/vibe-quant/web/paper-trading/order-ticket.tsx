import { useEffect, useRef, useState } from 'react';
import { randomUUID } from '@aime/shared/uuid';
import { pluginRequest, PluginRequestError } from '@app/plugin-sdk/web';
import { Badge, Button, Input, Label } from '@app/plugin-ui';
import { toast } from 'sonner';
import { useMarketSearch } from '../use-market-search';
import type { DemoPending } from '../../paper-trading';
import type { Engine, Instrument } from '../../shared';
import {
  entryFeeShare,
  executionPrice,
  paperCapitalRequired,
  paperCloseLots,
  paperFee,
  isPerpetual,
  demoMinimumError,
  minimumOpenQuantityMessage,
  paperMaxLeverage,
  paperQuantityUnit,
  validPaperSize,
  withinPaperNotionalLimits,
  paperCurrency,
  paperExecutionFee,
  paperFutureProduct,
  paperPnl,
  type PaperMark,
  paperTradable,
  shanghaiDay,
  type PaperFill,
  type PaperAccount,
  type PaperPosition,
  type PaperSide,
} from '../../paper-trading';
import { PaperInstrumentPicker } from './instrument-picker';
import { PaperContractChoices } from './contract-choices';
import { dateTime, number } from '../strategies/format';
import { useMarketView } from '../use-market-view';
import { priceText } from './records';

const messages: Record<string, string> = {
  DEMO_MARK_PRICE_UNAVAILABLE: '等待 Binance Demo 更新永续标记价格',
  'DEMO_EXCHANGE_-4164': '标记价格已变化，请按最新最低开仓数量重新确认',
  DEMO_RECORD_CLEARED: '该历史委托的本地记录已清空',
  DEMO_ORDER_NOT_FOUND: 'Binance Demo 已确认未收到该笔委托，可重新下单',
  PAPER_SIGNAL_EXPIRED: '委托已过期，可核对行情后重新下单',
  DEMO_CANCELED: 'Binance Demo 已撤销该笔委托',
  DEMO_EXPIRED: '该笔委托已在 Binance Demo 过期',
  DEMO_EXPIRED_IN_MATCH: '该笔委托已在 Binance Demo 撮合时过期',
  DEMO_REJECTED: 'Binance Demo 已拒绝该笔委托',
  DEMO_ORDER_IN_PROGRESS: '账户已有委托等待 Binance 确认',
  DEMO_OPPOSITE_POSITION: '单向持仓模式下请先平掉反向持仓',
  DEMO_ACCOUNT_REQUIRED: '请先绑定 Binance Demo 账户',
  PAPER_QUOTE_UNAVAILABLE: '当前合约暂无可成交的实时报价',
  PAPER_POSITION_CHANGED: '可离场数量已变化，请核对最新持仓',
  PAPER_MULTIPLIER_MISSING: '合约乘数尚未同步',
  PAPER_STOCK_T1: '当日买入的股票须在后续交易日卖出',
  PAPER_ENGINE_CHANGED: '行情源已切换，请重新打开交易单',
  PAPER_GROUP_MISSING: '交易账户不存在或无权访问',
  PAPER_INSUFFICIENT_FUNDS: '账户可用资金不足',
  PAPER_UNTRADEABLE: '该标的当前不可交易，请检查交易规则和行情状态',
  PAPER_ACCOUNT_TYPE_MISMATCH: '请选择与标的市场匹配的模拟账户',
  PAPER_NOTIONAL_LIMIT: '成交额超出该交易对的市价单限额',
  PAPER_INVALID_ORDER: '请核对交易方向和数量',
};

export interface PaperOrderTarget {
  symbol: string;
  optionSource?: string;
  entryId?: string;
}

export function OrderTicket({
  pluginId,
  account,
  availableCash,
  engine,
  target,
  marketSymbol,
  closing,
  mark,
  quoteFailed,
  ready,
  confirmedOrderId,
  busy,
  onBusy,
  onChange,
  onReload,
}: {
  pluginId: string;
  account: PaperAccount;
  availableCash: number;
  engine?: Engine;
  target: PaperOrderTarget;
  marketSymbol: string;
  closing?: PaperPosition;
  mark?: PaperMark;
  quoteFailed?: boolean;
  ready: boolean;
  confirmedOrderId?: string | null;
  busy: boolean;
  onBusy: (value: boolean) => void;
  onChange: (target: PaperOrderTarget | null) => void;
  onReload: (pendingId?: string) => void;
}) {
  const { symbol, entryId: closeId } = target;
  const [openingSide, setSide] = useState<PaperSide>('long');
  const side = closing?.entry.side ?? openingSide;
  const [quantity, setQuantity] = useState<string>();
  const pending = useRef(false);
  const attempt = useRef<{ payload: string; id: string } | undefined>(
    undefined,
  );
  const ticket = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ticket.current?.scrollIntoView({ block: 'nearest' });
  }, [target]);
  const crypto = account.settings.accountType === 'crypto';
  const demo = account.settings.execution === 'binance-demo';
  const activeSymbol = engine ? symbol : '';
  const view = useMarketView(
    pluginId,
    crypto ? '' : activeSymbol,
    0,
    engine,
    'paper',
  );
  const catalog = useMarketSearch<Instrument>(
    pluginId,
    symbol.startsWith('BINANCE.')
      ? '/paper-trading/instruments?accountType=crypto&q=' +
          encodeURIComponent(symbol.replace(/-PERP$/, ''))
      : null,
    0,
    0,
  );
  const item = crypto
    ? catalog.items.find((i) => i.symbol === symbol)
    : view?.view?.instrument;
  const stock = item?.kind === 'stock';
  const perpetual = isPerpetual(symbol);
  const currency = paperCurrency(account.settings);
  const [leverageInput, setLeverage] = useState<string>();
  const leverage = perpetual
    ? (closing?.entry.leverage ??
      Number(leverageInput ?? account.settings.leverage ?? 1))
    : 1;
  const step = item?.cryptoRules?.step ?? (stock ? 100 : 1);
  const now = Date.now() / 1000;
  const openingPerpetual = demo && perpetual && !closeId;
  const opening =
    mark?.perpetualOpening && mark.perpetualOpening.validUntil > now
      ? mark.perpetualOpening
      : undefined;
  const defaultSize = openingPerpetual
    ? opening?.minQuantity
    : item?.cryptoRules
      ? Math.max(step, item.cryptoRules.min)
      : step;
  const quantityUnit = item
    ? paperQuantityUnit(
        item.kind === 'continuous' ? 'future' : item.kind,
        symbol,
      )
    : '手';
  const closeSize =
    closing && demo
      ? Number(
          (
            Math.floor(Number((closing.remaining / step).toPrecision(15))) *
            step
          ).toPrecision(15),
        )
      : closing?.remaining;
  const inputSize = quantity ?? closeSize ?? defaultSize ?? '';
  const size = Number(inputSize);
  const { settings } = account;
  const price = executionPrice(
    mark,
    side,
    !!closeId,
    now,
    settings.slippageTicks,
    item?.priceTick,
  );
  const sale = closing && paperCloseLots(closing, size);
  const multiplier =
    sale?.cost.multiplier ??
    closing?.cost.multiplier ??
    (stock || item?.kind === 'crypto' ? 1 : item?.volumeMultiple);
  const notional =
    price !== null && multiplier && size > 0 ? price * size * multiplier : null;
  const fee =
    demo || notional === null
      ? null
      : paperFee(
          paperExecutionFee(settings, symbol, !!closeId),
          notional,
          crypto,
        );
  const required =
    item && paperTradable(item) && !closeId && notional !== null && fee !== null
      ? paperCapitalRequired(item.kind, notional, fee, leverage)
      : null;
  function orderIssue() {
    if (crypto && !demo)
      return '旧加密账户仅保留本地记录，请先绑定 Binance Demo';
    if (!engine) return '等待行情引擎连接';
    if (symbol && crypto !== symbol.startsWith('BINANCE.'))
      return '请选择与标的市场匹配的模拟账户，或切换交易标的';
    if (!activeSymbol) return '请选择交易标的';
    if (catalog.error && demo) return 'Binance Demo 交易对目录暂不可用';
    if (demo && !catalog.loading && !item)
      return '该合约在 Binance Demo 暂不可交易';
    if (view?.error) return '行情连接失败，正在重试';
    if (!item) return '正在读取合约…';
    if (view?.view?.mode === 'history') return '此标的仅有历史行情';
    if (!paperTradable(item)) return '该标的暂不可交易，请检查交易规则及行情';
    if (view?.view?.mode === 'limit') return '实时订阅名额已满';
    if (!multiplier) return '等待合约乘数同步';
    if (closeId && !closing) return '该笔持仓已平仓';
    if (closing && stock && shanghaiDay(now) <= shanghaiDay(closing.entry.time))
      return '股票当日买入，下一交易日起可卖出';
    if (!demo && quoteFailed) return '读取行情失败，正在重试';
    if (!demo && price === null)
      return settings.slippageTicks
        ? '等待可按账户滑点成交的实时报价'
        : '等待可成交的实时报价';
    if (openingPerpetual) {
      if (!opening) return messages.DEMO_MARK_PRICE_UNAVAILABLE;
      if (item.cryptoRules && opening.minQuantity > item.cryptoRules.max)
        return '当前最低开仓数量超过该合约的市价单上限';
      if (size < opening.minQuantity)
        return minimumOpenQuantityMessage(opening.minQuantity, symbol);
    }
    if (!validPaperSize(item, size) || (closing && size > closing.remaining))
      return '请核对交易数量';
    if (
      !Number.isInteger(leverage) ||
      leverage < 1 ||
      leverage > paperMaxLeverage
    )
      return '请核对永续杠杆倍数';
    if (
      !demo &&
      notional !== null &&
      !withinPaperNotionalLimits(item, notional, !!closing)
    )
      return '请核对交易对的最小或最大成交额';
    if (!demo && required !== null && required > availableCash)
      return messages.PAPER_INSUFFICIENT_FUNDS;
    return '';
  }
  const blocked = orderIssue();
  async function submit() {
    if (pending.current || blocked || !ready) return;
    if (
      openingPerpetual &&
      (!opening || opening.validUntil <= Date.now() / 1000)
    ) {
      toast.error(messages.DEMO_MARK_PRICE_UNAVAILABLE);
      return;
    }
    pending.current = true;
    onBusy(true);
    const order = {
      engine: view?.view?.engine ?? engine,
      symbol: activeSymbol,
      quantity: size,
      ...(perpetual && !closeId && { leverage }),
      side,
      entryId: closeId,
    };
    const payload = JSON.stringify(order);
    if (
      attempt.current?.payload !== payload ||
      confirmedOrderId === attempt.current.id
    )
      attempt.current = { payload, id: randomUUID() };
    try {
      const fill = await pluginRequest<PaperFill | DemoPending>(
        pluginId,
        '/paper-trading/groups/' + account.id + '/orders',
        {
          method: 'POST',
          body: JSON.stringify({
            ...order,
            id: attempt.current.id,
          }),
        },
      );
      if ('pending' in fill) {
        toast.info('委托已提交，正在核对 Binance Demo 回报');
        onReload(attempt.current.id);
        return;
      }
      attempt.current = undefined;
      onReload();
      if (closing) onChange({ symbol });
      toast.success(
        `已模拟成交 ${fill.symbol} · ${fill.quantity} ${paperQuantityUnit(fill.kind, fill.symbol)} · ${priceText(fill.price)}`,
      );
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const minimumError = demoMinimumError(code, symbol);
      if (
        error instanceof PluginRequestError &&
        (minimumError || messages[code] || code.startsWith('DEMO_EXCHANGE_'))
      )
        attempt.current = undefined;
      toast.error(
        minimumError ||
          messages[code] ||
          (code.startsWith('DEMO_EXCHANGE_')
            ? 'Binance Demo 拒绝委托，错误码 ' + code.slice(14)
            : '') ||
          '成交状态待核实，请查看成交记录或重试同一笔交易',
      );
      onReload(attempt.current?.id);
    } finally {
      pending.current = false;
      onBusy(false);
    }
  }
  return (
    <div
      ref={ticket}
      aria-label="模拟下单"
      role="region"
      className="min-w-0 self-start space-y-3 rounded-lg border p-3 sm:p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{closing ? '持仓离场' : '模拟下单'}</h3>
        <div
          role="group"
          aria-label="下单操作"
          className="flex min-w-0 flex-wrap items-center gap-1"
        >
          {marketSymbol &&
            !marketSymbol.startsWith('KQ.') &&
            (symbol !== marketSymbol || closing) && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => onChange({ symbol: marketSymbol })}
              >
                返回 {marketSymbol}
              </Button>
            )}
          {!closeId && symbol && (
            <PaperContractChoices
              pluginId={pluginId}
              target={target}
              item={item}
              pairs={catalog.items}
              loadingPairs={catalog.loading}
              engine={view?.view?.engine ?? engine}
              busy={busy}
              onChange={onChange}
            />
          )}
          <PaperInstrumentPicker
            crypto={crypto}
            pluginId={pluginId}
            product={
              paperFutureProduct(target.optionSource ?? symbol) ??
              (!symbol || item?.kind === 'option'
                ? paperFutureProduct(marketSymbol)
                : undefined)
            }
            symbol={symbol}
            disabled={busy}
            onSelect={(next) => onChange({ symbol: next })}
          />
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => onChange(null)}
          >
            收起下单
          </Button>
        </div>
      </div>
      {symbol && (
        <>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <strong className="break-all font-mono">{symbol}</strong>
              <p className="text-xs text-muted-foreground">{item?.name}</p>
            </div>
            <div className="text-right">
              <span className="mr-2 text-xs text-muted-foreground">最新价</span>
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
                {item.kind === 'crypto'
                  ? perpetual
                    ? 'USDT 永续'
                    : 'USDT 现货 · 1×'
                  : stock
                    ? '股票 · T+1'
                    : item.kind === 'option'
                      ? '期权'
                      : '期货'}
              </Badge>
            )}
            {!!multiplier && !stock && !crypto && (
              <span>每手乘数 {multiplier}</span>
            )}
            {item?.cryptoRules && (
              <span>
                数量步长 {priceText(step)} {quantityUnit}
                {(!perpetual || !closing) &&
                  item.cryptoRules.minNotional > 0 &&
                  ` · 最低成交额 ${priceText(item.cryptoRules.minNotional)} USDT`}
                {item.cryptoRules.maxNotional !== undefined &&
                  ` · 最高成交额 ${priceText(item.cryptoRules.maxNotional)} USDT`}
              </span>
            )}
            {openingPerpetual && opening && (
              <span>
                标记价格 {priceText(opening.markPrice)} USDT · 最低开仓数量{' '}
                {opening.minQuantity} {quantityUnit}
              </span>
            )}
            {closing && (
              <span>
                可离场 {closing.remaining} {quantityUnit} ·{' '}
                {closing.entry.kind === 'option' ? '持仓均价' : '开仓价'}{' '}
                {priceText(closing.cost.entryPrice)}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-end gap-3">
            {!closing && (item?.kind === 'future' || perpetual) && (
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
                {closing ? '离场数量' : '开仓数量'}（{quantityUnit}）
              </Label>
              <Input
                id="paper-size"
                type="number"
                className="w-28"
                min={openingPerpetual ? opening?.minQuantity : step}
                step={step}
                max={closing?.remaining}
                value={inputSize}
                aria-invalid={
                  openingPerpetual &&
                  !!opening &&
                  quantity !== undefined &&
                  size < opening.minQuantity
                }
                aria-describedby="paper-order-status"
                disabled={busy}
                onChange={(e) => setQuantity(e.target.value)}
              />
            </div>
            {perpetual && (
              <Label className="grid gap-1.5">
                杠杆（倍）
                <Input
                  className="w-24"
                  type="number"
                  min="1"
                  max={paperMaxLeverage}
                  step="1"
                  value={leverageInput ?? leverage}
                  disabled={busy || !!closing}
                  onChange={(e) => setLeverage(e.target.value)}
                />
              </Label>
            )}
            <Button
              disabled={!!blocked || !ready || busy}
              onClick={() => void submit()}
            >
              {busy
                ? '成交中…'
                : closing
                  ? stock || item?.kind === 'option' || (crypto && !perpetual)
                    ? '卖出离场'
                    : side === 'long'
                      ? '卖出平多'
                      : '买入平空'
                  : stock || item?.kind === 'option' || (crypto && !perpetual)
                    ? '买入'
                    : side === 'long'
                      ? '买入开多'
                      : '卖出开空'}
            </Button>
          </div>
          {sale && (
            <p className="text-xs text-muted-foreground">
              {closing?.entry.kind === 'option' && '先进先出 · '}
              本次平仓成本均价 {priceText(sale.cost.entryPrice)}
              {price !== null && fee !== null && (
                <>
                  {' '}
                  · 预计净盈亏{' '}
                  {number(
                    paperPnl(sale.cost, size, price) -
                      fee -
                      sale.lots.reduce(
                        (sum, lot) =>
                          sum + entryFeeShare(lot.entry, lot.remaining),
                        0,
                      ),
                  )}{' '}
                  {currency}
                </>
              )}
            </p>
          )}
          <p
            id="paper-order-status"
            role="status"
            className="text-xs text-muted-foreground"
          >
            {blocked ||
              (demo
                ? '由 Binance Demo 按市价撮合'
                : engine === 'tdx' || crypto
                  ? '按实时对手价模拟成交'
                  : '按提交时的最新价模拟成交')}
            {!blocked && ' · 参考成交价 ' + priceText(price)}
            {fee !== null &&
              ' · 预计手续费 ' +
                (crypto ? priceText(fee) : number(fee)) +
                ' ' +
                currency}
            {required !== null &&
              ' · 所需资金 ' +
                (crypto ? priceText(required) : number(required)) +
                ' ' +
                currency}
          </p>
        </>
      )}
    </div>
  );
}
