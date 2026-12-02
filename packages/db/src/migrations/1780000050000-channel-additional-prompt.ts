import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ChannelAdditionalPrompt1780000050000 implements MigrationInterface {
  async up(db: QueryRunner) {
    await db.query(
      "ALTER TABLE channel_connections ADD COLUMN additional_prompt text NOT NULL DEFAULT ''",
    );
  }

  async down(db: QueryRunner) {
    await db.query(
      'ALTER TABLE channel_connections DROP COLUMN additional_prompt',
    );
  }
}
