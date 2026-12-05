import type { MigrationInterface, QueryRunner } from 'typeorm';

export const selections = 'plugin_vibe_quant_paper_account_selections';

export class PaperAccountSelection1796515200000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`CREATE TABLE ${selections} (
      user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      group_id uuid NOT NULL REFERENCES plugin_vibe_quant_paper_groups(id) ON DELETE CASCADE
    )`);
  }

  async down(runner: QueryRunner) {
    await runner.query(`DROP TABLE ${selections}`);
  }
}

export class PaperTrading1796256000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`CREATE TABLE plugin_vibe_quant_paper_groups (
      id uuid PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(user_id, name)
    )`);
    await runner.query(`CREATE TABLE plugin_vibe_quant_paper_fills (
      group_id uuid NOT NULL REFERENCES plugin_vibe_quant_paper_groups(id) ON DELETE CASCADE,
      id uuid NOT NULL, entry_id uuid, sequence bigint GENERATED ALWAYS AS IDENTITY,
      quantity integer NOT NULL CHECK(quantity > 0), details jsonb NOT NULL,
      PRIMARY KEY(group_id, id),
      FOREIGN KEY(group_id, entry_id) REFERENCES plugin_vibe_quant_paper_fills(group_id, id)
    )`);
    await runner.query(
      'CREATE INDEX ON plugin_vibe_quant_paper_fills(group_id, entry_id)',
    );
  }
  async down(runner: QueryRunner) {
    await runner.query(
      'DROP TABLE plugin_vibe_quant_paper_fills, plugin_vibe_quant_paper_groups',
    );
  }
}

export class PaperAccounts1796428800000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`ALTER TABLE plugin_vibe_quant_paper_groups ADD COLUMN settings jsonb NOT NULL
      DEFAULT '{"initialCapital":1000000,"entryFee":{"mode":"fixed","value":0},"exitFee":{"mode":"fixed","value":0},"slippageTicks":0}'::jsonb`);
  }
  async down(runner: QueryRunner) {
    await runner.query(
      'ALTER TABLE plugin_vibe_quant_paper_groups DROP COLUMN settings',
    );
  }
}
