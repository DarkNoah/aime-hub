import type { Engine, Instrument } from '../../shared.js';
import { optionMode, type OptionMode } from '../../option-selection.js';
import { ReadCache } from '../read-cache.js';
import { indexOptionSeries } from '../../option-families.js';
import type {
  ProductSyncContract,
  ProductSyncContractPage,
  ProductSyncOption,
  ProductSyncOverview,
  ProductSyncResult,
} from '../../product-sync-types.js';
import {
  ClickHouseClient,
  ClickHouseError,
  timeSql,
  versionSql,
} from '../clickhouse-client.js';

interface SelectionCounts {
  productKey: string;
  selected: boolean;
  selectedContracts: number;
}

interface ProductCounts {
  productKey: string;
  total: number;
  ready: number;
  directMatched: number;
  directReady: number;
}

const contractPageSize = 60;

export class ProductSyncStore extends ClickHouseClient {
  private readonly targets = new ReadCache<Map<string, number>>(15_000, 1);

  private readonly references = new ReadCache<string[]>(15_000, 1);

  async initialize() {
    const tables = [
      {
        name: 'quant_product_sync_selections',
        columns:
          'engine LowCardinality(String), userId String, target String, productKey String, isContract Bool, selected Bool',
        order: '(engine, userId, target)',
      },
      {
        name: 'quant_option_preferences',
        columns: 'userId String, symbol String, mode String',
        order: '(userId, symbol)',
      },
      {
        name: 'quant_product_sync_progress',
        columns:
          'engine LowCardinality(String), symbol String, latest Map(String, UInt32), firstBarAt UInt32, lastBarAt UInt32, outcome LowCardinality(String), nextCheckAt Float64',
        order: '(engine, symbol)',
      },
    ];
    for (const { name, columns, order } of tables) {
      try {
        await this.request(`SELECT * FROM ${this.table(name)} LIMIT 0`);
      } catch (error) {
        if (!(error instanceof ClickHouseError) || error.code !== 60)
          throw error;
        await this.request(`CREATE TABLE IF NOT EXISTS ${this.table(name)}
          (${columns}, version UInt64) ENGINE = ReplacingMergeTree(version) ORDER BY ${order}`);
      }
    }
  }

  /** Option product_id may be absent or identify the underlying. Listed
   * alphanumeric contracts carry their own family (notably MO versus IM).
   * Numeric ETF options are grouped using the qualified underlying ETF.
   * Project the existing directory so previously persisted metadata works too. */
  private catalog() {
    return `WITH
        splitByChar('.', symbol)[2] AS instrumentId,
        splitByChar('.', symbol)[1] AS exchangeId,
        extract(instrumentId, '^([A-Za-z]+)[0-9]') AS contractFamily,
        JSONExtractString(metadata, 'underlying') AS underlyingSymbol,
        JSONExtractString(metadata, 'product') AS declaredProduct,
        multiIf(contractFamily != '', contractFamily,
          kind = 'option' AND match(underlyingSymbol, '^[A-Za-z]+[.][0-9]+$'),
            splitByChar('.', underlyingSymbol)[2],
          match(declaredProduct, '^[A-Za-z0-9_]+$'), declaredProduct, '') AS family
      SELECT symbol, metadata, underlyingSymbol, concat(exchangeId, '.', upper(family)) AS productKey,
        JSONExtractString(metadata, 'name') AS name, toBool(JSONExtractBool(metadata, 'expired')) AS expired,
        JSONExtractString(metadata, 'kind') AS kind
      FROM ${this.table('quant_instruments')} FINAL
      WHERE engine = {engine:String} AND kind IN ('future','option') AND family != ''`;
  }

  private selections() {
    return this.table('quant_product_sync_selections');
  }

  async preferredMode(userId: string, symbol: string) {
    const [row] = await this.rows<{ mode: string }>(
      `SELECT mode FROM ${this.table('quant_option_preferences')} FINAL WHERE userId = {userId:String} AND symbol = {symbol:String}`,
      { userId, symbol },
    );
    return row?.mode === optionMode ? optionMode : 'off';
  }

  async saveMode(userId: string, symbol: string, mode: OptionMode | 'off') {
    await this.execute(
      `INSERT INTO ${this.table('quant_option_preferences')} SELECT {userId:String}, {symbol:String}, {mode:String}, ${versionSql}`,
      { userId, symbol, mode },
      undefined,
      `option-mode:${userId}:${symbol}`,
    );
    this.references.clear();
  }

  private selectedTargets() {
    return `SELECT target FROM ${this.selections()} FINAL WHERE engine = {engine:String} AND selected`;
  }

  private selectedContracts() {
    const selected = this.selectedTargets();
    return `SELECT symbol FROM (${this.catalog()}) WHERE NOT expired
      AND (symbol IN (${selected} AND isContract) OR productKey IN (${selected} AND NOT isContract))`;
  }

  previewSymbols() {
    return this.references.read('tqsdk', async () => {
      const rows = await this.rows<{ symbol: string }>(
        `SELECT DISTINCT symbol FROM ${this.table('quant_option_preferences')} FINAL
         WHERE mode = {mode:String} AND symbol IN (SELECT symbol FROM ${this.table('quant_instruments')} FINAL
           WHERE engine = 'tqsdk' AND NOT JSONExtractBool(metadata, 'expired'))`,
        { mode: optionMode },
      );
      const symbols = new Set<string>();
      for (const { symbol } of rows) {
        symbols.add(symbol);
        const spot = indexOptionSeries(symbol)?.underlying;
        if (spot) symbols.add(spot);
      }
      return [...symbols].sort();
    });
  }

  liveTargets() {
    return this.targets.read('tqsdk', async () => {
      if (
        !(
          await this.rows(`${this.selectedTargets()} LIMIT 1`, {
            engine: 'tqsdk',
          })
        ).length
      )
        return new Map<string, number>();
      const rows = await this.rows<{ symbol: string; latest: number }>(
        `SELECT c.symbol AS symbol, p.latest['60'] AS latest FROM (${this.selectedContracts()}) AS c
         LEFT JOIN (SELECT symbol, latest FROM ${this.progress()} FINAL WHERE engine = {engine:String}) AS p
         ON p.symbol = c.symbol ORDER BY c.symbol SETTINGS join_use_nulls = 0`,
        { engine: 'tqsdk' },
      );
      return new Map(rows.map((row) => [row.symbol, row.latest]));
    });
  }

  async syncedOptions(userId: string, source: string, onlyCheck: boolean) {
    const series = indexOptionSeries(source);
    const prefix = series?.month
      ? `CFFEX.${series.option}${series.month}-`
      : '';
    const selected = `SELECT target FROM ${this.selections()} FINAL
      WHERE engine = {engine:String} AND userId = {userId:String} AND selected`;
    const rows = await this.rows<{ metadata: string }>(
      `SELECT metadata FROM (${this.catalog()}) WHERE kind = 'option' AND NOT expired
       AND ${prefix ? 'startsWith(symbol, {prefix:String})' : 'underlyingSymbol = {source:String}'}
       AND (productKey IN (${selected} AND NOT isContract) OR symbol IN (${selected} AND isContract))
       ${onlyCheck ? 'LIMIT 1' : ''}`,
      { engine: 'tqsdk', userId, source, prefix },
    );
    return rows.map(({ metadata }) => JSON.parse(metadata) as Instrument);
  }

  async commodityProducts() {
    // TQ is the shared directory's source of listed commodity contracts, including for stock-only engines.
    return this.rows<{ symbol: string; name: string }>(
      `SELECT productKey AS symbol, argMax(name, symbolSource) AS name
       FROM (SELECT productKey, name, symbol AS symbolSource FROM (${this.catalog()})
         WHERE kind = 'future' AND NOT expired
         AND splitByChar('.', productKey)[1] IN ('SHFE', 'DCE', 'CZCE', 'INE', 'GFEX'))
       GROUP BY productKey ORDER BY productKey`,
      { engine: 'tqsdk' },
    );
  }

  private progress() {
    return this.table('quant_product_sync_progress');
  }

  private saved() {
    return `SELECT symbol FROM ${this.progress()} FINAL
      WHERE engine = {engine:String} AND lastBarAt > 0`;
  }

  async overview(engine: Engine, userId: string): Promise<ProductSyncOverview> {
    const ownSelections = `SELECT target, productKey, isContract FROM ${this.selections()} FINAL
       WHERE engine = {engine:String} AND userId = {userId:String} AND selected`;
    const params = { engine, userId };
    const [selections, rows] = await Promise.all([
      this.rows<SelectionCounts>(
        `SELECT productKey, toBool(countIf(NOT isContract) > 0) AS selected,
           toUInt32(countIf(isContract)) AS selectedContracts
         FROM (${ownSelections}) GROUP BY productKey`,
        params,
      ),
      this.rows<ProductCounts>(
        `SELECT productKey, toUInt32(count()) AS total,
         toUInt32(countIf(hasData)) AS ready, toUInt32(countIf(isDirect)) AS directMatched,
         toUInt32(countIf(isDirect AND hasData)) AS directReady
       FROM (SELECT productKey,
         symbol IN (SELECT target FROM (${ownSelections}) WHERE isContract) AS isDirect,
         symbol IN (${this.saved()}) AS hasData
         FROM (${this.catalog()}) WHERE NOT expired)
       GROUP BY productKey`,
        params,
      ),
    ]);
    const options = new Map<string, ProductSyncOption>();
    const optionFor = (key: string) => {
      let option = options.get(key);
      if (!option) {
        option = {
          key,
          selected: false,
          selectedContracts: 0,
          ready: 0,
          total: 0,
        };
        options.set(key, option);
      }
      return option;
    };
    let selectedContracts = 0;
    for (const row of selections) {
      const option = optionFor(row.productKey);
      option.selected = row.selected;
      option.selectedContracts = row.selectedContracts;
      selectedContracts += row.selectedContracts;
    }
    let matched = 0;
    let ready = 0;
    for (const row of rows) {
      const option = optionFor(row.productKey);
      option.total = row.total;
      option.ready = row.ready;
      matched += option.selected ? row.total : row.directMatched;
      ready += option.selected ? row.ready : row.directReady;
    }
    return {
      options: [...options.values()].sort((a, b) => a.key.localeCompare(b.key)),
      matched,
      ready,
      selectedContracts,
    };
  }

  async contracts(
    engine: Engine,
    userId: string,
    productKey: string,
    query = '',
    cursor = '',
  ): Promise<ProductSyncContractPage> {
    const rows = await this.rows<ProductSyncContract>(
      `SELECT c.symbol AS symbol, c.name AS name, c.expired AS expired,
         toBool(c.symbol IN (SELECT target FROM ${this.selections()} FINAL WHERE engine = {engine:String}
           AND userId = {userId:String} AND productKey = {productKey:String} AND isContract AND selected)) AS selected,
         toBool(p.lastBarAt > 0) AS ready, p.firstBarAt AS firstBarAt, p.lastBarAt AS lastBarAt,
         multiIf(p.outcome != 'partial', p.outcome, p.lastBarAt > 0, 'ready', '') AS outcome
       FROM (${this.catalog()}) AS c
       LEFT JOIN (SELECT symbol, firstBarAt, lastBarAt, outcome FROM ${this.progress()} FINAL
         WHERE engine = {engine:String}) AS p ON p.symbol = c.symbol
       WHERE c.productKey = {productKey:String} AND (NOT c.expired OR selected)
         AND c.symbol > {cursor:String} AND (positionCaseInsensitiveUTF8(c.symbol,{query:String}) > 0
           OR positionCaseInsensitiveUTF8(c.name,{query:String}) > 0)
       ORDER BY c.symbol LIMIT ${contractPageSize + 1} SETTINGS join_use_nulls = 0`,
      { engine, userId, productKey, cursor, query: query.trim() },
    );
    const items = rows
      .slice(0, contractPageSize)
      .map(({ firstBarAt, lastBarAt, outcome, ...contract }) => ({
        ...contract,
        ...(firstBarAt ? { firstBarAt } : {}),
        ...(lastBarAt ? { lastBarAt } : {}),
        ...(outcome ? { outcome } : {}),
      }));
    return {
      items,
      nextCursor: rows.length > contractPageSize ? items.at(-1)!.symbol : null,
    };
  }

  async setSelected(
    engine: Engine,
    userId: string,
    key: string,
    selected: boolean,
  ) {
    // Scope both the validation and write to one query so disabling an expired
    // selection works without permitting synthetic or wildcard subscriptions.
    if (!/^[A-Za-z0-9]+[.][A-Za-z0-9_.-]+$/.test(key)) return false;
    const source = selected
      ? `SELECT productKey, symbol = {key:String} AS isContract FROM (${this.catalog()})
         WHERE NOT expired AND (productKey = {key:String} OR symbol = {key:String})
         ORDER BY isContract DESC LIMIT 1`
      : `SELECT productKey, isContract FROM ${this.selections()} FINAL
         WHERE engine = {engine:String} AND userId = {userId:String} AND target = {key:String}`;
    const result = await this.execute(
      `INSERT INTO ${this.selections()}
       SELECT {engine:String}, {userId:String}, {key:String}, productKey, isContract, {selected:Bool}, ${versionSql}
       FROM (${source})`,
      { engine, userId, key, selected: String(selected) },
      undefined,
      `product-selection:${engine}:${userId}:${key}`,
    );
    if (result.writtenRows) this.targets.clear();
    return result.writtenRows > 0;
  }

  async record(engine: Engine, ownerId: string, results: ProductSyncResult[]) {
    if (!results.length) return;
    const symbols = results.map((row) => row.symbol);
    const result = await this.execute(
      `INSERT INTO ${this.progress()}
       SELECT {engine:String}, r.symbol, mapUpdate(p.latest,
         mapFromArrays(mapKeys(r.latest),
           arrayMap(k -> greatest(p.latest[k], r.latest[k]), mapKeys(r.latest)))),
         if(p.firstBarAt = 0 OR r.firstBarAt = 0, greatest(p.firstBarAt, r.firstBarAt),
           least(p.firstBarAt, r.firstBarAt)), greatest(p.lastBarAt, r.lastBarAt), r.outcome,
         ${timeSql} + if(r.outcome IN ('error', 'empty'), 300, 60), ${versionSql}
       FROM input('symbol String, latest Map(String, UInt32), firstBarAt UInt32, lastBarAt UInt32, outcome String') AS r
       LEFT JOIN (SELECT symbol, latest, firstBarAt, lastBarAt FROM ${this.progress()} FINAL
         WHERE engine = {engine:String} AND symbol IN (SELECT arrayJoin(JSONExtract({symbols:String}, 'Array(String)')))) AS p
         ON p.symbol = r.symbol
       WHERE EXISTS (SELECT 1 FROM ${this.table('quant_leases')} FINAL
         WHERE engine = {engine:String} AND ownerId = {ownerId:String} AND expiresAt > ${timeSql})
       SETTINGS join_use_nulls = 0 FORMAT JSONEachRow`,
      { engine, ownerId, symbols: JSON.stringify(symbols) },
      results.map((row) => JSON.stringify(row)).join('\n'),
      `collector:${engine}`,
    );
    if (!result.writtenRows) throw new Error('WRITER_LEASE_LOST');
  }
}
