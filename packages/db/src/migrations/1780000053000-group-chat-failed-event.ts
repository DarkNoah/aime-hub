import type { MigrationInterface, QueryRunner } from 'typeorm';

export class GroupChatFailedEvent1780000053000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(
      'ALTER TABLE group_chat_agents ADD COLUMN failed_event_version text',
    );
    // Older rooms recorded the dispatch error and its backoff deadline on the event.
    await runner.query(`UPDATE group_chat_agents a SET failed_event_version=(
      SELECT e.version FROM group_chat_events e
      WHERE e.agent_id=a.id AND e.error=a.error AND e.status IN ('pending','failed')
      ORDER BY e.lease_until DESC NULLS LAST, e.created_at DESC LIMIT 1
    ) WHERE a.status='failed' AND a.error IS NOT NULL`);
  }
  async down(runner: QueryRunner) {
    await runner.query(
      'ALTER TABLE group_chat_agents DROP COLUMN failed_event_version',
    );
  }
}
