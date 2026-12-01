import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ScopedChannels1780000046000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE channel_connections (
      id uuid PRIMARY KEY,
      scope_key text NOT NULL,
      provider text NOT NULL,
      actor_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      external_bot_id text NOT NULL,
      credential text NOT NULL,
      sender_ids text[] NOT NULL,
      enabled boolean NOT NULL,
      target text NOT NULL CHECK (target IN ('room','thread')),
      thread_id text,
      revision uuid NOT NULL,
      UNIQUE (scope_key, provider),
      UNIQUE (provider, external_bot_id)
    )`);
    await db.query(`CREATE TABLE channel_deliveries (
      connection_id uuid NOT NULL REFERENCES channel_connections(id) ON DELETE CASCADE,
      message_id text NOT NULL,
      PRIMARY KEY (connection_id, message_id)
    )`);
  }
  async down(db: QueryRunner) {
    await db.query('DROP TABLE channel_deliveries, channel_connections');
  }
}
