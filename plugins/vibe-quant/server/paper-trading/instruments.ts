import { marketEngines, catalogEngineSql } from '../market-engines.js';
import type { MarketSources } from '../market-engines.js';
import {
  indexOptionSeries,
  optionContractTargets,
} from '../../option-families.js';
import type { PaperFill } from '../../paper-trading.js';
import { indexSymbolPattern } from '../../signal-types.js';
import type { Engine, Instrument } from '../../shared.js';
import type { ClickHouseClient } from '../clickhouse-client.js';

/** Older ETF option fills have numeric codes that do not identify the ETF. */
export async function withOptionUnderlyings(
  store: Pick<ClickHouseClient, 'table' | 'rows'>,
  fills: PaperFill[],
) {
  const missing = new Set<string>();
  for (const fill of fills)
    if (
      fill.kind === 'option' &&
      fill.engine === 'tqsdk' &&
      !fill.underlying &&
      !optionContractTargets(fill.symbol)
    )
      missing.add(fill.symbol);
  if (!missing.size) return fills;
  try {
    const rows = await store.rows<{ symbol: string; underlying: string }>(
      `SELECT symbol, JSONExtractString(metadata, 'underlying') AS underlying
       FROM ${store.table('quant_instruments')} FINAL WHERE engine='tqsdk'
       AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)')))`,
      { symbols: JSON.stringify([...missing]) },
    );
    const parents = new Map(
      rows.map(({ symbol, underlying }) => [symbol, underlying]),
    );
    return fills.map((fill) => {
      const underlying = !fill.underlying && parents.get(fill.symbol);
      return underlying ? { ...fill, underlying } : fill;
    });
  } catch {
    // The account ledger remains readable if the optional market catalog is offline.
    console.warn('[paper-trading] Historical option underlyings unavailable');
    return fills;
  }
}

export async function paperInstruments(
  store: Pick<ClickHouseClient, 'table' | 'rows'>,
  engine: Engine,
  product: string,
  query: string,
  cursor?: string,
  routing?: MarketSources,
  accountType: 'domestic' | 'crypto' = 'domestic',
) {
  if (accountType !== 'crypto' && !product && !query)
    return { items: [], nextCursor: null };
  const series = indexOptionSeries('KQ.m@' + product);
  const limit = 60;
  const [rank, after] = cursor?.split(':') ?? [];
  const rows = await store.rows<{ metadata: string; rank: number }>(
    `WITH JSONExtractString(metadata, 'kind') AS kind,
       upper(extract(symbol, '^([A-Za-z]+[.][A-Za-z]+)[0-9]')) AS family,
       upper(replaceRegexpOne(JSONExtractString(metadata, 'underlying'), '[0-9]+$', '')) AS parent,
       multiIf({product:String} != '' AND kind = 'future' AND family = {product:String}, 0,
         {product:String} != '' AND kind = 'option' AND (family = {product:String}
           OR parent = {product:String} OR ({optionFamily:String} != '' AND family = {optionFamily:String})), 1, 2) AS rank
     SELECT metadata, rank FROM ${store.table('quant_instruments')} FINAL
     WHERE ${routing ? `engine IN (SELECT arrayJoin(JSONExtract({engines:String}, 'Array(String)'))) AND engine = ${catalogEngineSql(routing)}` : 'engine = {engine:String}'} AND NOT JSONExtractBool(metadata, 'expired')
       AND NOT JSONExtractBool(metadata, 'historyOnly')
       AND ${accountType === 'crypto' ? "engine='binance' AND kind='crypto' AND JSONHas(metadata,'cryptoRules')" : "(kind = 'stock' OR (engine = 'tqsdk' AND kind IN ('future', 'option')))"}
       AND JSONExtractString(metadata, 'assetClass') IN ('', 'stock') AND NOT match(symbol, {indexPattern:String})
       AND (${accountType === 'crypto' ? '1' : "rank < 2 OR {query:String} != ''"})
       AND ({query:String} = '' OR positionCaseInsensitiveUTF8(symbol, {query:String}) > 0
         OR positionCaseInsensitiveUTF8(JSONExtractString(metadata, 'name'), {query:String}) > 0)
       ${cursor ? 'AND (rank, symbol) > ({rank:UInt8}, {after:String})' : ''}
     ORDER BY rank, symbol LIMIT ${limit + 1}`,
    {
      engine,
      engines: JSON.stringify(routing ? marketEngines(routing) : [engine]),
      product,
      query,
      optionFamily: series ? 'CFFEX.' + series.option : '',
      indexPattern: indexSymbolPattern.source,
      ...(cursor ? { rank, after } : {}),
    },
  );
  const items = rows
    .slice(0, limit)
    .map((row) => JSON.parse(row.metadata) as Instrument);
  return {
    items,
    nextCursor:
      rows.length > limit
        ? `${rows[limit - 1].rank}:${items[limit - 1].symbol}`
        : null,
  };
}
