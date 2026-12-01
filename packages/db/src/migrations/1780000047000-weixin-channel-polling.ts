import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WeixinChannelPolling1780000047000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE weixin_channel_poll (
      connection_id uuid PRIMARY KEY REFERENCES channel_connections(id) ON DELETE CASCADE,
      cursor text NOT NULL DEFAULT '',
      available_at timestamptz NOT NULL DEFAULT now(),
      lease uuid,
      needs_login boolean NOT NULL DEFAULT false
    )`);
  }
  async down(db: QueryRunner) {
    await db.query('DROP TABLE weixin_channel_poll');
  }
}
