import {
  continuousFamily,
  type Engine,
  type Instrument,
} from '../../shared.js';
import type { MarketStore } from '../clickhouse.js';
import { historicalInstrument } from '../symbols.js';
import { indexOptionSeries } from '../../option-families.js';

export async function hasOptionProduct(
  store: Pick<MarketStore, 'rows' | 'table'>,
  engine: Engine,
  source: string,
) {
  if (indexOptionSeries(source)) return true;
  const family = continuousFamily(source) ?? '';
  const rows = await store.rows(
    `SELECT 1 FROM ${store.table('quant_instruments')} FINAL
     WHERE engine={engine:String} AND JSONExtractString(metadata,'kind')='option'
       AND (JSONExtractString(metadata,'underlying')={source:String} OR
         ({family:String} != '' AND replaceRegexpOne(JSONExtractString(metadata,'underlying'), '[0-9]+$', '')={family:String}))
     LIMIT 1`,
    { engine, source, family },
  );
  return rows.length > 0;
}

/** Include expired contracts. Only minute bars observed at the decision time
 * can make any of these candidates eligible in the SDK. */
export async function optionChain(
  store: MarketStore,
  engine: Engine,
  sources: string[],
  start: number,
  end: number,
): Promise<Instrument[]> {
  const months = new Map<string, string>();
  for (const source of sources) {
    const series = indexOptionSeries(source);
    if (series?.month)
      months.set(`CFFEX.${series.option}${series.month}-`, series.underlying);
  }
  const params = {
    engine,
    sources: JSON.stringify(sources),
    months: JSON.stringify([...months.keys()]),
    start: String(start),
    end: String(end),
  };
  const rows = await store.rows<{ metadata: string }>(
    `SELECT metadata FROM ${store.table('quant_instruments')} FINAL
     WHERE engine={engine:String} AND JSONExtractString(metadata,'kind')='option'
       AND (has(JSONExtract({sources:String},'Array(String)'), JSONExtractString(metadata,'underlying'))
         OR arrayExists(prefix -> startsWith(symbol,prefix), JSONExtract({months:String},'Array(String)')))`,
    params,
  );
  const instruments = new Map<string, Instrument>();
  for (const row of rows) {
    const item: Instrument = JSON.parse(row.metadata);
    instruments.set(item.symbol, item);
  }
  // Imported index option bars can predate the saved catalog.
  if (months.size) {
    const saved = await store.rows<{ symbol: string }>(
      `SELECT DISTINCT symbol FROM ${store.table('bars')} WHERE engine={engine:String} AND duration=60
       AND time >= {start:UInt64} AND time < {end:UInt64}
       AND arrayExists(prefix -> startsWith(symbol,prefix), JSONExtract({months:String},'Array(String)'))`,
      params,
    );
    for (const { symbol } of saved) {
      if (!instruments.has(symbol)) {
        const prefix = symbol.slice(0, symbol.indexOf('-') + 1);
        instruments.set(symbol, {
          ...historicalInstrument(symbol),
          underlying: months.get(prefix)!,
          priceTick: 0.2,
        });
      }
    }
  }
  return [...instruments.values()];
}

/** Only completed minutes before the first requested bar. Split at Shanghai 06:00
 * and 18:00 so the SDK calendar can assign night sessions to the exchange date. */
export function optionVolumePrefix(
  store: Pick<MarketStore, 'rows' | 'table' | 'localMinutes'>,
  engine: Engine,
  symbols: string[],
  start: number,
) {
  const dayStart = Math.floor((start + 8 * 3600) / 86400) * 86400 - 8 * 3600;
  const since = symbols.every((s) => s.startsWith('CFFEX.'))
    ? dayStart
    : dayStart - 32 * 86400;
  const local = store.localMinutes(engine, symbols, since, start);
  const saved = `SELECT symbol, time, volume FROM ${store.table('bars')} FINAL
    WHERE engine={engine:String} AND duration=60
      AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)')))
      AND time >= {since:Int64} AND time < {start:UInt64}`;
  let source = saved;
  let external: FormData | undefined;
  if (local.length) {
    // Supply the read-only collector's minute window as an external table.
    // The local observation wins on overlap, matching the chart's bar merge.
    external = new FormData();
    external.set('live_minutes_format', 'JSONEachRow');
    external.set(
      'live_minutes_structure',
      'symbol String, time UInt64, volume Float64',
    );
    const rows = local.map(({ symbol, time, volume }) =>
      JSON.stringify({ symbol, time, volume }),
    );
    external.set('live_minutes', new Blob([rows.join('\n')]), 'minutes.jsonl');
    source = `SELECT * FROM (${saved}) WHERE (symbol, time) NOT IN (SELECT symbol, time FROM live_minutes)
      UNION ALL SELECT symbol,time,volume FROM live_minutes`;
  }
  return store.rows<{ symbol: string; stamp: number; lots: number }>(
    `SELECT symbol, toFloat64(min(time)) AS stamp, sum(volume) AS lots FROM (${source})
     GROUP BY symbol, intDiv(time + 8*3600, 6*3600)
     ORDER BY symbol, stamp DESC LIMIT 5 BY symbol`,
    {
      engine,
      symbols: JSON.stringify(symbols),
      since: String(since),
      start: String(start),
    },
    external,
  );
}
