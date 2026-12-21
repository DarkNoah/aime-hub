import type { Instrument, Quote, OrderBook, Bar } from '../../shared.js';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { BigNumber } from 'bignumber.js';
import {
  isPerpetual,
  type DemoCredentials,
  type DemoWallet,
  type PaperFill,
  type PaperSide,
} from '../../paper-trading.js';

const origins = {
  spot: 'https://demo-api.binance.com',
  futures: 'https://demo-fapi.binance.com',
} as const;
type Venue = keyof typeof origins;
type Params = Record<string, string>;
export interface DemoIntent {
  monitor?: PaperFill['monitor'];
  reason?: string;
  symbol: string;
  name: string;
  side: PaperSide;
  quantity: number;
  entryId: string | null;
  entryPrice?: number;
  leverage?: number;
  closeAll?: boolean;
  strategyId?: string;
  strategyName?: string;
  signalDirection?: PaperSide;
}
interface ExchangeOrder {
  orderId: number | string;
  clientOrderId: string;
  symbol: string;
  executedQty: string;
  status: string;
}
interface ExchangeTrade {
  id: string;
  orderId: number | string;
  qty: string;
  quoteQty: string;
  price: string;
  commission: string;
  commissionAsset: string;
  time: number;
}
export class DemoApiError extends Error {
  constructor(
    readonly code: number,
    readonly status: number,
    readonly duplicate = false,
  ) {
    super('Binance Demo ' + code);
  }
}
export class DemoReject extends Error {}
const apiSymbol = (symbol: string) =>
  symbol.slice('BINANCE.'.length).replace(/-PERP$/, '');
export const clientOrderId = (group: string, id: string) =>
  createHmac('sha256', group).update(id).digest('hex').slice(0, 32);
// Binance accepts decimal notation for quantity.
function decimal(value: number) {
  return value.toLocaleString('en-US', {
    useGrouping: false,
    maximumFractionDigits: 20,
  });
}
type Transport = (
  url: URL,
  method: string,
  headers: Record<string, string>,
) => Promise<{ status: number; text: string }>;
export function demoTransport(proxy?: string): Transport {
  return async (url, method, headers) => {
    if (!proxy) {
      const res = await fetch(url, {
        method,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(9000),
      });
      return { status: res.status, text: await res.text() };
    }
    // Credentials, proxy and signed URL travel through stdin, never argv or logs.
    return new Promise((resolve, reject) => {
      const child = spawn(
        'curl',
        [
          '--disable',
          '--silent',
          '--max-time',
          '9',
          '--max-filesize',
          '8388608',
          '--noproxy',
          '',
          '--write-out',
          '\n%{http_code}',
          '--config',
          '-',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );
      const quote = (s: string) => {
        return JSON.stringify(s);
      };
      const chunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error('Demo transport unavailable'));
        const bytes = Buffer.concat(chunks).toString();
        const end = bytes.lastIndexOf('\n');
        resolve({
          status: Number(bytes.slice(end + 1)),
          text: bytes.slice(0, end),
        });
      });
      child.stdin.on('error', reject);
      child.stdin.end(
        [
          `proxy = ${quote(proxy)}`,
          `request = ${quote(method)}`,
          `url = ${quote(url.href)}`,
          ...Object.entries(headers).map(
            ([k, v]) => `header = ${quote(k + ': ' + v)}`,
          ),
        ].join('\n'),
      );
    });
  };
}
export class BinanceDemo {
  constructor(private transport: Transport) {}
  private async request<T>(
    venue: Venue,
    path: string,
    params: Params = {},
    key?: DemoCredentials,
    method = 'GET',
  ): Promise<T> {
    const url = new URL(path, origins[venue]);
    const query = new URLSearchParams(params);
    const headers: Record<string, string> = {};
    if (key) {
      query.set('timestamp', String(Date.now()));
      query.set('recvWindow', '10000');
      query.set(
        'signature',
        createHmac('sha256', key.apiSecret)
          .update(query.toString())
          .digest('hex'),
      );
      headers['X-MBX-APIKEY'] = key.apiKey;
    }
    url.search = query.toString();
    const response = await this.transport(url, method, headers);
    // Keep exchange identifiers intact when they exceed the safe JS integer range.
    let data;
    try {
      data = JSON.parse(
        response.text.replace(/("(?:orderId|uid|id)"\s*:\s*)(\d+)/g, '$1"$2"'),
      );
    } catch {
      throw new DemoApiError(0, response.status);
    }
    if (response.status >= 400 || Number(data?.code) < 0)
      throw new DemoApiError(
        Number(data?.code) || 0,
        response.status,
        /duplicate/i.test(String(data?.msg)),
      );
    return data;
  }
  async catalog(future: boolean): Promise<Instrument[]> {
    type Filter = {
      filterType: string;
      stepSize?: string;
      minQty?: string;
      maxQty?: string;
      tickSize?: string;
      minNotional?: string;
      notional?: string;
    };
    const data = await this.request<{
      symbols: {
        symbol: string;
        baseAsset: string;
        quoteAsset: string;
        status: string;
        isSpotTradingAllowed?: boolean;
        contractType?: string;
        marginAsset?: string;
        filters: Filter[];
      }[];
    }>(
      future ? 'futures' : 'spot',
      future ? '/fapi/v1/exchangeInfo' : '/api/v3/exchangeInfo',
    );
    return data.symbols.flatMap((row) => {
      if (
        row.status !== 'TRADING' ||
        row.quoteAsset !== 'USDT' ||
        !/^[A-Z0-9]+USDT$/.test(row.symbol) ||
        (future
          ? row.contractType !== 'PERPETUAL' || row.marginAsset !== 'USDT'
          : !row.isSpotTradingAllowed)
      )
        return [];
      const lots = row.filters.filter(
        (f) =>
          f.filterType === 'LOT_SIZE' || f.filterType === 'MARKET_LOT_SIZE',
      );
      const step = Math.max(...lots.map((f) => Number(f.stepSize)));
      const max = Math.min(
        ...lots.map((f) => Number(f.maxQty)).filter((n) => n > 0),
      );
      if (!(step > 0) || !Number.isFinite(max)) return [];
      const cost = row.filters.find(
        (f) => f.filterType === 'MIN_NOTIONAL' || f.filterType === 'NOTIONAL',
      );
      return [
        {
          symbol: 'BINANCE.' + row.symbol + (future ? '-PERP' : ''),
          name: row.baseAsset + '/USDT' + (future ? ' 永续' : ''),
          kind: 'crypto' as const,
          exchange: 'BINANCE',
          product: row.baseAsset,
          underlying: '',
          expired: false,
          priceTick: Number(
            row.filters.find((f) => f.filterType === 'PRICE_FILTER')?.tickSize,
          ),
          volumeMultiple: 1,
          cryptoRules: {
            step,
            min: Math.max(...lots.map((f) => Number(f.minQty))),
            max,
            minNotional: Number(cost?.notional ?? cost?.minNotional ?? 0),
          },
        },
      ];
    });
  }
  async perpetualOpening(
    symbol: string,
    rules: NonNullable<Instrument['cryptoRules']>,
  ) {
    const data = await this.request<{
      symbol: string;
      markPrice: string;
      time: number;
    }>('futures', '/fapi/v1/premiumIndex', { symbol: apiSymbol(symbol) });
    const price = new BigNumber(data.markPrice);
    const validUntil = Number(data.time) / 1000 + 15;
    if (
      data.symbol !== apiSymbol(symbol) ||
      !price.isFinite() ||
      !price.gt(0) ||
      !Number.isFinite(validUntil) ||
      validUntil <= Date.now() / 1000
    )
      throw new DemoReject('DEMO_MARK_PRICE_UNAVAILABLE');
    // Compare whole steps in USDT so an exactly divisible decimal never rounds up.
    const stepValue = price.times(rules.step);
    const firstLot = rules.min || rules.step;
    const extraValue = BigNumber.maximum(
      0,
      new BigNumber(rules.minNotional).minus(price.times(firstLot)),
    );
    const extraSteps = extraValue
      .dividedToIntegerBy(stepValue)
      .plus(extraValue.mod(stepValue).isZero() ? 0 : 1);
    const minQuantity = extraSteps.times(rules.step).plus(firstLot).toNumber();
    if (!Number.isFinite(minQuantity) || minQuantity <= 0)
      throw new DemoReject('PAPER_UNTRADEABLE');
    return { markPrice: price.toNumber(), validUntil, minQuantity };
  }
  async ticker(symbol: string): Promise<{ quote: Quote; book: OrderBook }> {
    const future = isPerpetual(symbol);
    const venue = future ? 'futures' : 'spot';
    const prefix = future ? '/fapi/v1/ticker/' : '/api/v3/ticker/';
    const params = { symbol: apiSymbol(symbol) };
    type Prices = {
      bidPrice: string;
      askPrice: string;
      bidQty: string;
      askQty: string;
      time?: number;
    };
    const [ticker, book] = await Promise.all([
      this.request<
        Prices & {
          lastPrice: string;
          openPrice: string;
          highPrice: string;
          lowPrice: string;
          volume: string;
          quoteVolume: string;
          closeTime: number;
        }
      >(venue, prefix + '24hr', params),
      future
        ? this.request<Prices>(venue, prefix + 'bookTicker', params)
        : undefined,
    ]);
    const data = book ?? ticker;
    const positive = (value: string) =>
      Number(value) > 0 ? Number(value) : null;
    const time = Number(ticker.closeTime) / 1000;
    if (!Number.isFinite(time) || !positive(ticker.lastPrice))
      throw new Error('Invalid Demo ticker');
    const bid = positive(data.bidPrice),
      ask = positive(data.askPrice);
    const bookTime = (data.time ?? ticker.closeTime) / 1000;
    return {
      quote: {
        symbol,
        time,
        last: Number(ticker.lastPrice),
        open: Number(ticker.openPrice),
        preClose: Number(ticker.openPrice),
        high: Number(ticker.highPrice),
        low: Number(ticker.lowPrice),
        volume: Number(ticker.volume),
        amount: Number(ticker.quoteVolume),
        openInterest: null,
        bid,
        ask,
        underlying: '',
      },
      book: {
        symbol,
        snapshotId: [bookTime, bid, ask, data.bidQty, data.askQty].join('/'),
        sourceTime: bookTime,
        receivedAt: Date.now() / 1000,
        timePrecision: 'exchange',
        bidPrices: [bid],
        askPrices: [ask],
        bidVolumes: [Number(data.bidQty)],
        askVolumes: [Number(data.askQty)],
        volumeUnit: 'source',
        underlying: '',
      },
    };
  }
  async closedBars(symbol: string, duration: 60 | 3600): Promise<Bar[]> {
    const future = isPerpetual(symbol);
    const query: Params = {
      symbol: apiSymbol(symbol),
      interval: duration === 60 ? '1m' : '1h',
      limit: '3',
    };
    if (!future) query.timeZone = '8';
    const rows = await this.request<(string | number)[][]>(
      future ? 'futures' : 'spot',
      future ? '/fapi/v1/klines' : '/api/v3/klines',
      query,
    );
    return rows
      .filter((r) => Number(r[6]) < Date.now())
      .map((r) => ({
        symbol,
        duration,
        time: Number(r[0]) / 1000,
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
        amount: Number(r[7]),
      }));
  }
  async spot(key: DemoCredentials) {
    return this.request<{
      uid: string;
      canTrade: boolean;
      balances: NonNullable<DemoWallet['spot']>;
    }>('spot', '/api/v3/account', { omitZeroBalances: 'true' }, key);
  }
  async wallet(key: DemoCredentials): Promise<DemoWallet> {
    const [spot, futures] = await Promise.all([
      this.spot(key)
        .then((s) =>
          s.balances.filter((a) => Number(a.free) || Number(a.locked)),
        )
        .catch(() => null),
      Promise.all([
        this.request<{
          assets: {
            asset: string;
            availableBalance: string;
            walletBalance: string;
            unrealizedProfit: string;
          }[];
        }>('futures', '/fapi/v3/account', {}, key),
        this.request<NonNullable<DemoWallet['futures']>['positions']>(
          'futures',
          '/fapi/v3/positionRisk',
          {},
          key,
        ),
      ])
        .then(([account, positions]) => {
          const usdt = account.assets.find((a) => a.asset === 'USDT');
          return {
            available: usdt?.availableBalance ?? '0',
            wallet: usdt?.walletBalance ?? '0',
            unrealized: usdt?.unrealizedProfit ?? '0',
            positions: positions.filter((p) => Number(p.positionAmt) !== 0),
          };
        })
        .catch(() => null),
    ]);
    return {
      spot,
      futures,
    };
  }
  async prepare(key: DemoCredentials, intent: DemoIntent, clientId: string) {
    const future = isPerpetual(intent.symbol),
      symbol = apiSymbol(intent.symbol);
    const buy = (intent.side === 'long') !== !!intent.entryId;
    const params: Params = {
      symbol,
      side: buy ? 'BUY' : 'SELL',
      type: 'MARKET',
      quantity: decimal(intent.quantity),
      newClientOrderId: clientId,
      newOrderRespType: future ? 'RESULT' : 'FULL',
    };
    if (future) {
      const [mode, positions] = await Promise.all([
        this.request<{ dualSidePosition: boolean }>(
          'futures',
          '/fapi/v1/positionSide/dual',
          {},
          key,
        ),
        this.request<{ positionAmt: string; positionSide: string }[]>(
          'futures',
          '/fapi/v3/positionRisk',
          { symbol },
          key,
        ),
      ]);
      const side = intent.side === 'long' ? 'LONG' : 'SHORT';
      const position = positions.find(
        (p) => p.positionSide === (mode.dualSidePosition ? side : 'BOTH'),
      );
      const amount =
        Number(position?.positionAmt ?? 0) * (intent.side === 'long' ? 1 : -1);
      if (intent.entryId && amount < intent.quantity)
        throw new DemoReject('PAPER_POSITION_CHANGED');
      if (!intent.entryId && amount < 0)
        throw new DemoReject('DEMO_OPPOSITE_POSITION');
      if (mode.dualSidePosition) params.positionSide = side;
      else if (intent.entryId) params.reduceOnly = 'true';
      if (!intent.entryId)
        await this.request(
          'futures',
          '/fapi/v1/leverage',
          { symbol, leverage: String(intent.leverage) },
          key,
          'POST',
        );
    }
    return params;
  }
  place(key: DemoCredentials, intent: DemoIntent, params: Params) {
    const future = isPerpetual(intent.symbol);
    return this.request<ExchangeOrder>(
      future ? 'futures' : 'spot',
      future ? '/fapi/v1/order' : '/api/v3/order',
      params,
      key,
      'POST',
    );
  }
  query(key: DemoCredentials, intent: DemoIntent, clientId: string) {
    const future = isPerpetual(intent.symbol);
    return this.request<ExchangeOrder>(
      future ? 'futures' : 'spot',
      future ? '/fapi/v1/order' : '/api/v3/order',
      { symbol: apiSymbol(intent.symbol), origClientOrderId: clientId },
      key,
    );
  }
  async receipt(
    key: DemoCredentials,
    intent: DemoIntent,
    clientId: string,
    order: ExchangeOrder,
    queuedAt: Date,
  ) {
    const symbol = apiSymbol(intent.symbol);
    if (order.symbol !== symbol || order.clientOrderId !== clientId)
      throw new Error('Order identity mismatch');
    if (
      ![
        'FILLED',
        'CANCELED',
        'EXPIRED',
        'EXPIRED_IN_MATCH',
        'REJECTED',
      ].includes(order.status)
    )
      return;
    const quantity = Number(order.executedQty);
    if (quantity === 0) throw new DemoReject('DEMO_' + order.status);
    if (!(quantity > 0) || quantity > intent.quantity)
      throw new Error('Invalid execution quantity');
    const future = isPerpetual(intent.symbol);
    const getTrades = (params: Params) =>
      this.request<ExchangeTrade[]>(
        future ? 'futures' : 'spot',
        future ? '/fapi/v1/userTrades' : '/api/v3/myTrades',
        { symbol, limit: '1000', ...params },
        key,
      );
    const orderId = String(order.orderId);
    const trades = new Map<string, ExchangeTrade>();
    let quantitySeen = 0;
    let page = await getTrades({ orderId });
    let cursor: bigint | undefined;
    while (true) {
      for (const trade of page) {
        if (String(trade.orderId) !== orderId || trades.has(trade.id)) continue;
        trades.set(trade.id, trade);
        quantitySeen += Number(trade.qty);
      }
      if (trades.size && Math.abs(quantitySeen - quantity) <= quantity * 1e-10)
        break;
      if (page.length < 1000) return;
      if (cursor === undefined) {
        // An orderId lookup can return the most recent 1000 trades. Scan
        // forward from before the signed request to recover any earlier fills.
        cursor = 0n;
        page = await getTrades({
          startTime: String(queuedAt.getTime() - 10000),
          endTime: String(Math.min(Date.now(), queuedAt.getTime() + 86400000)),
        });
      } else {
        const after = BigInt(page[page.length - 1].id) + 1n;
        if (after <= cursor) return;
        cursor = after;
        page = await getTrades({ fromId: String(after) });
      }
    }
    const executions = [...trades.values()];
    const amount = executions.reduce((s, t) => s + Number(t.quoteQty), 0);
    const price = amount / quantity;
    if (!(price > 0) || !Number.isFinite(price))
      throw new Error('Invalid fill price');
    const fees = new Map<string, number>();
    for (const t of executions) {
      if (!t.commissionAsset || !Number.isFinite(Number(t.commission)))
        throw new Error('Invalid commission');
      fees.set(
        t.commissionAsset,
        (fees.get(t.commissionAsset) ?? 0) + Number(t.commission),
      );
    }
    const baseFee = fees.get(symbol.slice(0, -4)) ?? 0;
    return {
      exchangeOrderId: String(order.orderId),
      quantity,
      price,
      fee: (fees.get('USDT') ?? 0) + baseFee * price,
      commissions: [...fees].map(([asset, amount]) => ({ asset, amount })),
      baseCommission: !future && !intent.entryId ? baseFee : 0,
      time:
        executions.reduce((latest, t) => Math.max(latest, t.time), 0) / 1000,
    };
  }
}
