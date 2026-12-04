import type { Bar, Engine, Quote, Tick } from '../../shared.js';
import type { MarketStore } from '../clickhouse.js';
import type { FeedBatch } from './feed.js';

/** A remote collector writes overlapping windows to the shared cache. Read through
 * the same store as the SDK and paper broker, including ticks which arrive after flush. */
export async function cachedBatch(
  store: Pick<MarketStore, 'quotes' | 'orderBooks' | 'rows' | 'table'>,
  engine: Engine,
  symbols: string[],
  now: number,
  since: number,
): Promise<FeedBatch> {
  const start = Math.max(now - 90, since);
  const params = {
    engine,
    symbols: JSON.stringify(symbols),
    start: String(Math.floor(start)),
    end: String(Math.floor(now)),
    ns: String(BigInt(Math.floor(start * 1000)) * 1000000n),
  };
  const filter =
    "engine={engine:String} AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String},'Array(String)')))";
  const [quotes, orderBooks, bars, ticks] = await Promise.all([
    engine === 'tdx'
      ? store.quotes(engine, symbols)
      : store.rows<Quote>(
          `SELECT symbol,time,last,preClose,open,high,low,volume,amount,openInterest,bid,ask,underlying FROM ${store.table('quotes')} FINAL
       WHERE ${filter} AND time BETWEEN {start:UInt64} AND {end:UInt64}+1 ORDER BY time,symbol`,
          params,
        ),

    store.orderBooks(engine, symbols),
    store.rows<Bar>(
      `SELECT symbol,duration,toFloat64(time) AS time,open,high,low,close,volume FROM ${store.table('bars')} FINAL
      WHERE ${filter} AND duration<86400 AND time>={start:UInt64}-86400 AND time+duration BETWEEN {start:UInt64} AND {end:UInt64}
      ORDER BY time,symbol`,
      params,
    ),
    engine === 'tqsdk'
      ? store.rows<Tick>(
          `SELECT symbol,toString(tickId) AS tickId,toString(timeNs) AS timeNs,tradingDay,receivedAt,last,volume,amount,
      openInterest,bid,bidVolume,ask,askVolume,priceTick,volumeMultiple,volumeUnit FROM ${store.table('ticks')} AS t FINAL
      WHERE ${filter} AND tradingDay BETWEEN toDate({start:UInt64},'Asia/Shanghai')-1 AND toDate({end:UInt64},'Asia/Shanghai')+16
        AND t.timeNs >= {ns:UInt64} ORDER BY t.timeNs,t.tickId,symbol`,
          params,
        )
      : [],
  ]);
  return {
    cursor: 'cache:' + now,
    receivedAt: now,
    quotes,
    orderBooks,
    bars,
    ticks,
  };
}
