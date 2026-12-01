import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WeixinChannelReplies1780000048000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(`CREATE TABLE weixin_channel_replies (
      message_id text PRIMARY KEY,
      connection_id uuid NOT NULL REFERENCES channel_connections(id) ON DELETE CASCADE,
      target text NOT NULL,
      target_id text NOT NULL,
      context text NOT NULL
    )`);
    await db.query(`CREATE TABLE weixin_reply_attempts (
      message_id text NOT NULL REFERENCES weixin_channel_replies(message_id) ON DELETE CASCADE,
      content_hash text NOT NULL,
      sent boolean NOT NULL DEFAULT false,
      PRIMARY KEY (message_id, content_hash)
    )`);
  }

  async down(db: QueryRunner) {
    await db.query('DROP TABLE weixin_reply_attempts, weixin_channel_replies');
  }
}
