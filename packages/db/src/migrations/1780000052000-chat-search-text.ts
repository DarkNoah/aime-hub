import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ChatSearchText1780000052000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    // Mastra stores both legacy plain text and serialized message parts in a text column.
    // Keep extraction independent of the Mastra schema creation order.
    await runner.query(`CREATE FUNCTION chat_search_text_parts(message_role text, message_type text, raw_content text)
      RETURNS SETOF text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE ROWS 3 AS $$
      DECLARE
        body jsonb;
        parts jsonb;
        signal jsonb;
        legacy jsonb;
        entry jsonb;
      BEGIN
        IF message_role NOT IN ('user', 'assistant', 'signal') THEN RETURN; END IF;
        BEGIN
          body := raw_content::jsonb;
        EXCEPTION WHEN invalid_text_representation THEN
          IF message_role <> 'signal' THEN RETURN NEXT raw_content; END IF;
          RETURN;
        WHEN data_exception THEN
          RETURN;
        END;

        parts := body->'parts';
        IF message_role = 'signal' THEN
          signal := body#>'{metadata,signal}';
          IF NOT (COALESCE(signal->>'type', message_type, '') = 'user' OR
            (COALESCE(signal->>'type', message_type, '') = 'notification' AND
             COALESCE(signal#>'{metadata,channelWebhook}', 'false') = 'true'::jsonb))
          THEN RETURN; END IF;
          legacy := signal->'contents';
          IF legacy IS NOT NULL AND legacy <> 'null'::jsonb THEN
            -- Older signals stored strings, text parts or user content envelopes here.
            FOR entry IN SELECT value FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(legacy) = 'array' THEN legacy ELSE jsonb_build_array(legacy) END)
            LOOP
              IF entry->>'role' = 'user' THEN entry := entry->'content'; END IF;
              IF jsonb_typeof(entry) = 'string' THEN
                RETURN NEXT entry #>> '{}';
              ELSE
                RETURN QUERY SELECT value->>'text' FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(entry) = 'array' THEN entry ELSE jsonb_build_array(entry) END)
                  WHERE value->>'type' = 'text' AND jsonb_typeof(value->'text') = 'string';
              END IF;
            END LOOP;
            RETURN;
          END IF;
        ELSIF jsonb_typeof(body) = 'array' THEN
          parts := body;
        ELSIF jsonb_typeof(body) <> 'object' THEN
          RETURN NEXT CASE WHEN jsonb_typeof(body) = 'string' THEN body #>> '{}' ELSE raw_content END;
          RETURN;
        END IF;

        IF jsonb_typeof(parts) = 'array' THEN
          RETURN QUERY SELECT value->>'text' FROM jsonb_array_elements(parts)
            WHERE value->>'type' = 'text' AND jsonb_typeof(value->'text') = 'string';
          IF FOUND THEN RETURN; END IF;
        END IF;
        -- Some older messages keep their display text alongside (or instead of) parts.
        IF message_role <> 'signal' AND jsonb_typeof(body->'content') = 'string' THEN
          RETURN NEXT body->>'content';
        END IF;
      END $$`);
  }

  async down(runner: QueryRunner) {
    await runner.query(
      'DROP FUNCTION chat_search_text_parts(text, text, text)',
    );
  }
}
