import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { SecretBox } from '../../../apps/server/src/lib/secret-box.js';
import { DemoBroker } from '../server/paper-trading/demo-broker.js';
import { BinanceDemo } from '../server/paper-trading/binance-demo.js';

export function demoExchangeFixture(db: DataSource) {
  const credentials = {
    apiKey: 'demo-key-for-fixture',
    apiSecret: 'demo-secret-for-fixture',
  };
  const placed = new Map<
    string,
    {
      orderId: number;
      clientOrderId: string;
      symbol: string;
      executedQty: string;
      status: string;
    }
  >();
  const requests: { path: string; method: string; params: URLSearchParams }[] =
    [];
  const behavior = {
    loseReply: false,
    hedge: false,
    baseFee: false,
    reject: false,
    lastPrice: 20002,
  };
  const api = new BinanceDemo(async (url, method, headers) => {
    const path = url.pathname,
      future = path.startsWith('/fapi/');
    assert.equal(
      url.origin,
      future ? 'https://demo-fapi.binance.com' : 'https://demo-api.binance.com',
    );
    const params = new URLSearchParams(url.search);
    if (headers['X-MBX-APIKEY']) {
      const signature = params.get('signature');
      params.delete('signature');
      assert.equal(
        signature,
        createHmac('sha256', credentials.apiSecret)
          .update(params.toString())
          .digest('hex'),
      );
      assert.equal(headers['X-MBX-APIKEY'], credentials.apiKey);
    }
    requests.push({ path, method, params });
    const symbol = params.get('symbol') ?? 'BTCUSDT';
    let data: unknown;
    if (path.endsWith('exchangeInfo'))
      data = {
        symbols: [
          {
            symbol,
            baseAsset: 'BTC',
            quoteAsset: 'USDT',
            status: 'TRADING',
            contractType: 'PERPETUAL',
            marginAsset: 'USDT',
            isSpotTradingAllowed: true,
            filters: [
              { filterType: 'PRICE_FILTER', tickSize: '0.1' },
              ...(future
                ? [{ filterType: 'MIN_NOTIONAL', notional: '50' }]
                : []),
              {
                filterType: 'LOT_SIZE',
                minQty: '0.001',
                stepSize: '0.001',
                maxQty: '100',
              },
            ],
          },
        ],
      };
    else if (path === '/fapi/v1/premiumIndex')
      data = { symbol, markPrice: '20000', time: Date.now() };
    else if (path === '/api/v3/account')
      data = {
        uid: 123456,
        canTrade: true,
        balances: [{ asset: 'USDT', free: '5000', locked: '0' }],
      };
    else if (path === '/fapi/v3/account')
      data = {
        assets: [
          {
            asset: 'USDT',
            availableBalance: '3000',
            walletBalance: '3100',
            unrealizedProfit: '4',
          },
        ],
      };
    else if (path.endsWith('positionRisk'))
      data = [
        {
          symbol,
          positionSide: behavior.hedge ? 'SHORT' : 'BOTH',
          positionAmt: placed.size ? '-1' : '0',
          entryPrice: '20001',
          markPrice: '20000',
          unRealizedProfit: '1',
        },
      ];
    else if (path.endsWith('positionSide/dual'))
      data = { dualSidePosition: behavior.hedge };
    else if (path.endsWith('/leverage'))
      data = { leverage: Number(params.get('leverage')) };
    else if (path.endsWith('/order') && method === 'POST') {
      if (behavior.reject)
        return {
          status: 400,
          text: JSON.stringify({ code: -1013, msg: 'Invalid quantity' }),
        };
      const client = params.get('newClientOrderId')!;
      assert.ok(!placed.has(client), 'duplicate exchange POST');
      const order = {
        orderId: placed.size + 100,
        clientOrderId: client,
        symbol,
        executedQty: params.get('quantity')!,
        status: 'FILLED',
      };
      placed.set(client, order);
      if (behavior.loseReply) {
        behavior.loseReply = false;
        throw Error('disconnected after acceptance');
      }
      data = order;
    } else if (path.endsWith('/order')) {
      data = placed.get(params.get('origClientOrderId')!);
      if (!data)
        return {
          status: 400,
          text: JSON.stringify({ code: -2013, msg: 'Order does not exist.' }),
        };
    } else if (path.endsWith('Trades')) {
      const row = [...placed.values()].find(
        (o) => o.orderId === Number(params.get('orderId')),
      )!;
      data = [
        {
          id: row.orderId + 1000,
          orderId: row.orderId,
          qty: row.executedQty,
          price: '20003',
          quoteQty: String(Number(row.executedQty) * 20003),
          commission: behavior.baseFee ? '0.000003' : '0.025',
          commissionAsset: behavior.baseFee ? 'BTC' : 'USDT',
          time: Date.now(),
        },
      ];
    } else if (path.endsWith('bookTicker'))
      data = {
        bidPrice: '20001',
        askPrice: '20003',
        bidQty: '1',
        askQty: '1',
        time: Date.now(),
      };
    else if (path.endsWith('/24hr'))
      data = {
        symbol,
        closeTime: Date.now(),
        lastPrice: String(behavior.lastPrice),
        bidPrice: '20001',
        askPrice: '20003',
        bidQty: '1',
        askQty: '1',
        openPrice: '20000',
        highPrice: '20008',
        lowPrice: '19992',
        volume: '2',
        quoteVolume: '40000',
      };
    else if (path.endsWith('/klines')) {
      const period = params.get('interval') === '1h' ? 3600000 : 60000;
      const open = Math.floor(Date.now() / period) * period;
      data = [open - period, open].map((at) => [
        at,
        '20000',
        '20008',
        '19992',
        '20002',
        '2',
        at + period - 1,
        '40000',
      ]);
    } else if (path.endsWith('/price')) data = { price: '20002' };
    else throw Error('Unexpected path ' + path);
    return { status: 200, text: JSON.stringify(data) };
  });
  const broker = new DemoBroker(
    db,
    new SecretBox('fixture', 'quant-demo'),
    () => api,
    async () => {},
  );
  return { broker, credentials, placed, requests, behavior };
}
