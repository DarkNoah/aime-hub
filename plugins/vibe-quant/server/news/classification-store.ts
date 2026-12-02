import { randomUUID } from 'node:crypto';
import type {
  Classified,
  NewsClassification,
  NewsClassificationSettings,
  NewsImpactAssessment,
  NewsImpactThreshold,
  NewsSummary,
} from '../../news-types.js';
import { defaultNewsImpactThreshold } from '../../news-types.js';
import {
  type ClickHouseClient,
  timeSql,
  versionSql,
} from '../clickhouse-client.js';

type Settings = NewsClassificationSettings & { revision: string };
export const newsClassificationRuleVersion = 4;
// Multi-event digests can require both relevance screens and a long target assessment.
export const newsClassificationTimeoutMs = 300_000;
export type ClassificationJob = {
  id: string;
  claimId: string;
  title: string;
  content: string;
};

export class NewsClassificationStore {
  constructor(
    private db: ClickHouseClient,
    private serviceId: string,
  ) {}

  private get settingsTable() {
    return this.db.table('news_classification_settings');
  }
  private get results() {
    return this.db.table('news_classifications');
  }
  private get lock() {
    return 'news:classify:' + this.serviceId;
  }

  async initialize() {
    await this.db.request(`CREATE TABLE IF NOT EXISTS ${this.settingsTable}
      (serviceId String, enabled Bool, model String, revision String, version UInt64)
      ENGINE = ReplacingMergeTree(version) ORDER BY serviceId`);
    await this.db.request(`CREATE TABLE IF NOT EXISTS ${this.results}
      (serviceId String, id String, bodyAt Float64, revision String, claimId String, status LowCardinality(String),
       attempts UInt32, nextRetryAt Float64, impacts String, version UInt64)
      ENGINE = ReplacingMergeTree(version) ORDER BY (serviceId, id)`);
    await this.db
      .request(`ALTER TABLE ${this.settingsTable} ADD COLUMN IF NOT EXISTS
      impactThreshold LowCardinality(String) DEFAULT '${defaultNewsImpactThreshold}'`);
    // Old decisions predate the significance screen. An empty threshold queues them for screening.
    await this.db.request(`ALTER TABLE ${this.results} ADD COLUMN IF NOT EXISTS
      impactThreshold LowCardinality(String) DEFAULT ''`);
    await this.db.request(`ALTER TABLE ${this.results}
      ADD COLUMN IF NOT EXISTS ruleVersion UInt16 DEFAULT 1,
      ADD COLUMN IF NOT EXISTS screeningReason String DEFAULT ''`);
  }

  async settings(): Promise<Settings> {
    const [row] = await this.db.rows<Settings>(
      `SELECT enabled, nullIf(model,'') AS model, impactThreshold, revision
      FROM ${this.settingsTable} FINAL WHERE serviceId = {serviceId:String}`,
      { serviceId: this.serviceId },
    );
    return (
      row ?? {
        enabled: false,
        model: null,
        impactThreshold: defaultNewsImpactThreshold,
        revision: '',
      }
    );
  }

  async configure(settings: {
    enabled: boolean;
    model: string | null;
    impactThreshold?: NewsImpactThreshold;
  }) {
    await this.db.execute(
      `INSERT INTO ${this.settingsTable} (serviceId, enabled, model, revision, version, impactThreshold)
      SELECT {serviceId:String}, {enabled:Bool}, {model:String}, {revision:String}, ${versionSql},
        coalesce(nullIf({impactThreshold:String}, ''), nullIf(max(impactThreshold), ''), '${defaultNewsImpactThreshold}')
      FROM ${this.settingsTable} FINAL WHERE serviceId = {serviceId:String}`,
      {
        serviceId: this.serviceId,
        enabled: String(settings.enabled),
        model: settings.model ?? '',
        impactThreshold: settings.impactThreshold ?? '',
        revision: randomUUID(),
      },
      undefined,
      this.lock,
    );
    return settings.impactThreshold ?? (await this.settings()).impactThreshold;
  }

  private currentSettings() {
    return `EXISTS (SELECT 1 FROM ${this.settingsTable} FINAL
      WHERE serviceId = {serviceId:String} AND enabled AND revision = {revision:String})`;
  }

  async claim(
    { revision, impactThreshold }: Settings,
    articleIds?: readonly string[],
  ): Promise<ClassificationJob | null> {
    if (articleIds?.length === 0) return null;
    const claimId = randomUUID();
    const params = {
      serviceId: this.serviceId,
      revision,
      impactThreshold,
      claimId,
      ruleVersion: String(newsClassificationRuleVersion),
      ...(articleIds && { ids: JSON.stringify(articleIds) }),
    };
    // The same exclusive query ID serializes claims, completions and setting changes.
    // A crashed worker's claim becomes eligible again after its inference deadline.
    const insert = await this.db.execute(
      `INSERT INTO ${this.results} (serviceId, id, bodyAt, revision, claimId, status, attempts, nextRetryAt, impacts, version, impactThreshold, ruleVersion)
      SELECT {serviceId:String}, a.id, assumeNotNull(a.contentFetchedAt), {revision:String}, {claimId:String}, 'processing',
        if(r.bodyAt = a.contentFetchedAt AND r.revision = {revision:String} AND r.ruleVersion = {ruleVersion:UInt16}, r.attempts + 1, 1), ${timeSql} + ${newsClassificationTimeoutMs / 1000 + 30}, '', ${versionSql}, {impactThreshold:String}, {ruleVersion:UInt16}
      FROM (SELECT id, contentFetchedAt, sortAt FROM ${this.db.table('news_articles')} FINAL
        WHERE contentStatus = 'ready' AND NOT contentTruncated AND contentFetchedAt IS NOT NULL
        ${articleIds ? "AND id IN (SELECT arrayJoin(JSONExtract({ids:String}, 'Array(String)')))" : ''}) AS a
      LEFT JOIN (SELECT id, bodyAt, revision, status, attempts, nextRetryAt, impactThreshold, ruleVersion FROM ${this.results} FINAL
        WHERE serviceId = {serviceId:String}) AS r ON a.id = r.id
      WHERE ${this.currentSettings()} AND (r.id = '' OR r.bodyAt != a.contentFetchedAt
        OR r.impactThreshold != {impactThreshold:String}
        ${articleIds ? "OR (r.status IN ('ready','unrelated') AND r.ruleVersion < {ruleVersion:UInt16})" : ''}
        OR (r.status NOT IN ('ready', 'unrelated') AND (r.revision != {revision:String} OR r.nextRetryAt <= ${timeSql})))
      ORDER BY a.sortAt DESC, a.id LIMIT 1 SETTINGS join_use_nulls = 0`,
      params,
      undefined,
      this.lock,
    );
    if (!insert.writtenRows) return null;
    const [job] = await this.db.rows<ClassificationJob>(
      `WITH claimed AS (
        SELECT id FROM ${this.results} FINAL WHERE serviceId = {serviceId:String} AND claimId = {claimId:String}
      ) SELECT id, {claimId:String} AS claimId, title,
        (SELECT content FROM ${this.db.table('news_contents')} FINAL WHERE id IN (SELECT id FROM claimed)) AS content
      FROM ${this.db.table('news_articles')} FINAL WHERE id IN (SELECT id FROM claimed)`,
      params,
    );
    return job ?? null;
  }

  async finish(
    job: ClassificationJob,
    revision: string,
    assessment: NewsImpactAssessment | null,
  ) {
    const success = assessment !== null;
    await this.db.execute(
      `INSERT INTO ${this.results}
      SELECT * REPLACE ({status:String} AS status, {impacts:String} AS impacts, {reason:String} AS screeningReason,
        if({success:Bool}, 0, ${timeSql} + least(3600, 30 * pow(2, least(attempts - 1, 7)))) AS nextRetryAt,
        ${versionSql} AS version)
      FROM ${this.results} FINAL WHERE serviceId = {serviceId:String} AND id = {id:String} AND claimId = {claimId:String}
        AND status = 'processing' AND ${this.currentSettings()}`,
      {
        serviceId: this.serviceId,
        revision,
        claimId: job.claimId,
        id: job.id,
        success: String(success),
        status: assessment
          ? assessment.hasMarketImpact
            ? 'ready'
            : 'unrelated'
          : 'failed',
        impacts: JSON.stringify(assessment?.impacts ?? []),
        reason: assessment?.screeningReason ?? '',
      },
      undefined,
      this.lock,
    );
  }

  async attach<
    T extends Pick<
      NewsSummary,
      'id' | 'contentFetchedAt' | 'contentStatus' | 'contentTruncated'
    >,
  >(articles: T[]): Promise<Classified<T>[]> {
    const ids = articles
      .filter(
        (item) => item.contentStatus === 'ready' && !item.contentTruncated,
      )
      .map((item) => item.id);
    const rows = ids.length
      ? await this.db.rows<{
          id: string;
          bodyAt: number;
          status: NewsClassification['status'] | 'unrelated';
          impactThreshold: NewsImpactThreshold;
          impacts: string;
          screeningReason: string;
        }>(
          `SELECT id, bodyAt, status, impactThreshold, impacts, screeningReason FROM ${this.results} FINAL WHERE serviceId = {serviceId:String}
       AND impactThreshold IN (SELECT impactThreshold FROM ${this.settingsTable} FINAL WHERE serviceId = {serviceId:String})
       AND id IN (SELECT arrayJoin(JSONExtract({ids:String}, 'Array(String)')))`,
          { serviceId: this.serviceId, ids: JSON.stringify(ids) },
        )
      : [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    return articles.map((article) => {
      const row = byId.get(article.id);
      let classification: NewsClassification | null = null;
      if (row && row.bodyAt === article.contentFetchedAt) {
        if (row.status === 'unrelated') {
          classification = {
            status: 'ready',
            impactThreshold: row.impactThreshold,
            hasMarketImpact: false,
            ...(row.screeningReason && {
              screeningReason: row.screeningReason,
            }),
            impacts: [],
          };
        } else if (row.status === 'ready') {
          classification = {
            status: 'ready',
            impactThreshold: row.impactThreshold,
            hasMarketImpact: true,
            ...(row.screeningReason && {
              screeningReason: row.screeningReason,
            }),
            impacts: JSON.parse(row.impacts),
          };
        } else classification = { status: row.status };
      }
      return { ...article, classification };
    });
  }
}
