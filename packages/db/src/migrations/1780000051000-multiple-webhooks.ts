import type { MigrationInterface, QueryRunner } from 'typeorm';

export class MultipleWebhooks1780000051000 implements MigrationInterface {
  async up(db: QueryRunner) {
    // Existing channels keep the empty key. Each new webhook uses its create
    // request UUID, so retrying a create cannot allocate another endpoint.
    await db.query(`ALTER TABLE channel_connections
      ADD COLUMN connection_key text NOT NULL DEFAULT '',
      ADD COLUMN display_name text NOT NULL DEFAULT '',
      ADD CHECK (provider='webhook' OR connection_key=''),
      DROP CONSTRAINT channel_connections_scope_key_provider_key,
      ADD UNIQUE (scope_key, provider, connection_key)`);
  }

  async down(db: QueryRunner) {
    // Restoring the old constraint fails atomically if a scope still has multiple webhooks.
    await db.query(`ALTER TABLE channel_connections
      ADD UNIQUE (scope_key, provider),
      DROP COLUMN connection_key,
      DROP COLUMN display_name`);
  }
}
