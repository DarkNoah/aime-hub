import type { MigrationInterface, QueryRunner } from 'typeorm';

export class GroupChatAgentUnreadRanges1780000055000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    // Existing cursors have no gaps. New messages above last_read_sequence are implicit.
    await runner.query(`ALTER TABLE group_chat_agents
      ADD COLUMN unread_ranges int8multirange NOT NULL DEFAULT '{}'`);
  }

  async down(runner: QueryRunner): Promise<void> {
    // A single forward cursor must replay some messages to avoid losing unread ones.
    await runner.query(`UPDATE group_chat_agents
      SET last_read_sequence = lower(unread_ranges) - 1 WHERE NOT isempty(unread_ranges)`);
    await runner.query(
      'ALTER TABLE group_chat_agents DROP COLUMN unread_ranges',
    );
  }
}
