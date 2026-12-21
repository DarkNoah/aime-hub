import type { MigrationInterface, QueryRunner } from 'typeorm';

export const selections = 'plugin_vibe_quant_paper_account_selections';
export const webhookEvents = 'plugin_vibe_quant_paper_webhook_events';

export class PaperWebhooks1796774400000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`ALTER TABLE plugin_vibe_quant_paper_groups
      ADD COLUMN webhook_secret text,
      ADD COLUMN webhook_notifications boolean NOT NULL DEFAULT false`);
    await db.query(`CREATE TABLE ${webhookEvents} (
      group_id uuid NOT NULL REFERENCES plugin_vibe_quant_paper_groups ON DELETE CASCADE,
      event_id text NOT NULL, request jsonb NOT NULL, order_id uuid NOT NULL,
      symbol text NOT NULL, notify boolean NOT NULL, PRIMARY KEY(group_id,event_id)
    )`);
    await db.query(`CREATE INDEX ON ${webhookEvents}(group_id,order_id)`);
    await db.query(
      `CREATE INDEX ON ${webhookEvents}(group_id,order_id) WHERE notify`,
    );
  }
  async down(db: QueryRunner) {
    await db.query(`DROP TABLE ${webhookEvents}`);
    await db.query(`ALTER TABLE plugin_vibe_quant_paper_groups
      DROP COLUMN webhook_secret, DROP COLUMN webhook_notifications`);
  }
}

export class PaperWebhookActions1797811200000 implements MigrationInterface {
  async up(db: QueryRunner) {
    // Derive the key from the stored request for existing and new events alike.
    await db.query(`ALTER TABLE ${webhookEvents}
      ADD COLUMN action text GENERATED ALWAYS AS (request->>'action') STORED,
      DROP CONSTRAINT ${webhookEvents}_pkey,
      ADD PRIMARY KEY (group_id, event_id, action)`);
  }

  async down(db: QueryRunner) {
    // The old key must fail atomically if an open and a close now share an ID.
    await db.query(`ALTER TABLE ${webhookEvents}
      DROP CONSTRAINT ${webhookEvents}_pkey,
      DROP COLUMN action,
      ADD PRIMARY KEY (group_id, event_id)`);
  }
}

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

export class PaperCryptoQuantities1796515201000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(
      'ALTER TABLE plugin_vibe_quant_paper_fills ALTER COLUMN quantity TYPE numeric',
    );
  }
  async down(db: QueryRunner) {
    // Refuse a lossy downgrade of existing fractional fills.
    await db.query(
      `ALTER TABLE plugin_vibe_quant_paper_fills ADD CONSTRAINT paper_integer_quantity CHECK (quantity = trunc(quantity))`,
    );
    await db.query(
      'ALTER TABLE plugin_vibe_quant_paper_fills ALTER COLUMN quantity TYPE integer, DROP CONSTRAINT paper_integer_quantity',
    );
  }
}

export class PaperRecordPages1796515203000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(
      'CREATE INDEX plugin_vibe_quant_paper_fill_sequence ON plugin_vibe_quant_paper_fills(group_id, sequence)',
    );
  }
  async down(db: QueryRunner) {
    await db.query('DROP INDEX plugin_vibe_quant_paper_fill_sequence');
  }
}

export const demoAccounts = 'plugin_vibe_quant_demo_accounts';
export const demoOrders = 'plugin_vibe_quant_demo_orders';

export class BinanceDemoOrders1796515202000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(
      "UPDATE plugin_vibe_quant_paper_strategies SET stopped_at=now(),notice='切换 Binance Demo 后请重新注册策略' WHERE engine='binance' AND stopped_at IS NULL",
    );
    await db.query(`CREATE TABLE ${demoAccounts} (
      group_id uuid PRIMARY KEY REFERENCES plugin_vibe_quant_paper_groups ON DELETE CASCADE,
      exchange_uid text NOT NULL UNIQUE, credentials text NOT NULL)`);
    await db.query(`CREATE TABLE ${demoOrders} (
      group_id uuid NOT NULL REFERENCES ${demoAccounts} ON DELETE CASCADE, id uuid NOT NULL,
      sequence bigint GENERATED ALWAYS AS IDENTITY, request jsonb NOT NULL, intent jsonb NOT NULL, state text NOT NULL DEFAULT 'queued',
      due timestamptz NOT NULL DEFAULT now(), claim uuid, reason text, hidden boolean NOT NULL DEFAULT false, misses integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(group_id,id))`);
    await db.query(
      `CREATE INDEX demo_account_queue ON ${demoOrders}(group_id,sequence) WHERE state IN ('queued','sent')`,
    );
    await db.query(
      `CREATE INDEX demo_due_orders ON ${demoOrders}(due) WHERE state IN ('queued','sent')`,
    );
  }
  async down(db: QueryRunner) {
    await db.query(`DROP TABLE ${demoOrders}, ${demoAccounts}`);
  }
}
