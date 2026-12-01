import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WeixinChannelBatches1780000049000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE weixin_channel_batches (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      connection_id uuid NOT NULL REFERENCES channel_connections(id) ON DELETE CASCADE,
      revision uuid NOT NULL,
      sender_id text NOT NULL,
      payloads text[] NOT NULL,
      due_at timestamptz NOT NULL,
      retry_at timestamptz NOT NULL DEFAULT '-infinity'
    )`);
    await db.query(
      'CREATE INDEX weixin_batches_sender ON weixin_channel_batches(connection_id,revision,sender_id,id)',
    );
    await db.query(
      'CREATE INDEX weixin_batches_due ON weixin_channel_batches(due_at)',
    );
  }
  async down(db: QueryRunner) {
    await db.query('DROP TABLE weixin_channel_batches');
  }
}
