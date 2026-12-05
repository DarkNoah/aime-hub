import type { MigrationInterface, QueryRunner } from 'typeorm';

export const registrations = 'plugin_vibe_quant_paper_strategies';
export const messages = 'plugin_vibe_quant_paper_strategy_messages';

export class PaperFillEvents1796428801000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TABLE ${messages} ADD COLUMN fill_sequence bigint`);
    await db.query(
      `CREATE UNIQUE INDEX plugin_vibe_quant_paper_pending_fills ON ${messages}(strategy_id, fill_sequence) WHERE fill_sequence IS NOT NULL`,
    );
  }
  async down(db: QueryRunner) {
    await db.query(`ALTER TABLE ${messages} DROP COLUMN fill_sequence`);
  }
}

export class PaperStrategies1796342400000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE ${registrations} (
      id uuid PRIMARY KEY, group_id uuid NOT NULL REFERENCES plugin_vibe_quant_paper_groups(id) ON DELETE CASCADE,
      name text NOT NULL, description text NOT NULL, source text NOT NULL, spec jsonb NOT NULL,
      engine text NOT NULL, thread_id text NOT NULL, starts_at timestamptz NOT NULL, ends_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), stopped_at timestamptz, fault text,
      worker uuid, lease_until timestamptz, cursor text, checkpoint jsonb NOT NULL DEFAULT '{}',
      last_event_at timestamptz, notice text
    )`);
    await db.query(
      `CREATE UNIQUE INDEX ON ${registrations}(group_id, name) WHERE stopped_at IS NULL`,
    );
    await db.query(
      `CREATE INDEX plugin_vibe_quant_paper_strategy_lots ON plugin_vibe_quant_paper_fills(group_id, (details->>'strategyName'), sequence) WHERE details ? 'strategyName'`,
    );
    await db.query(`CREATE TABLE ${messages} (
      id uuid PRIMARY KEY, strategy_id uuid NOT NULL REFERENCES ${registrations}(id) ON DELETE CASCADE,
      prompt text NOT NULL, due timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
      attempts integer NOT NULL DEFAULT 0, error text
    )`);
    await db.query(`CREATE INDEX ON ${messages}(due)`);
  }
  async down(db: QueryRunner) {
    await db.query('DROP INDEX plugin_vibe_quant_paper_strategy_lots');
    await db.query(`DROP TABLE ${messages}, ${registrations}`);
  }
}
