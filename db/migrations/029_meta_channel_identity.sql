ALTER TABLE provider_links
  ADD COLUMN IF NOT EXISTS channel text;

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS channel text;

ALTER TABLE outbound_replies
  ADD COLUMN IF NOT EXISTS channel text;

UPDATE provider_links
SET channel = CASE WHEN provider = 'meta' THEN 'messenger' ELSE 'legacy' END
WHERE channel IS NULL;

UPDATE messages
SET channel = COALESCE(
  CASE
    WHEN jsonb_typeof(raw_payload -> 'channel') = 'string'
      THEN NULLIF(BTRIM(raw_payload ->> 'channel'), '')
  END,
  CASE WHEN provider = 'meta' THEN 'messenger' ELSE 'legacy' END
)
WHERE channel IS NULL;

WITH reply_targets AS (
  SELECT reply.id,
         COALESCE(
           review.inbound_message_id,
           CASE
             WHEN reply.effect_key ~ '^follow-up:[0-9a-fA-F-]{36}:[12]$'
               THEN split_part(reply.effect_key, ':', 2)::uuid
           END
         ) AS message_id
  FROM outbound_replies AS reply
  LEFT JOIN shadow_reviews AS review
    ON reply.effect_key = 'shadow-review-reply:' || review.id::text
)
UPDATE outbound_replies AS reply
SET channel = COALESCE(
  target.channel,
  CASE WHEN target.provider = 'meta' THEN 'messenger' END,
  'legacy'
)
FROM reply_targets AS reply_target
LEFT JOIN messages AS target ON target.id = reply_target.message_id
WHERE reply.id = reply_target.id
  AND reply.channel IS NULL;

ALTER TABLE provider_links
  ALTER COLUMN channel SET NOT NULL;

ALTER TABLE messages
  ALTER COLUMN channel SET NOT NULL;

ALTER TABLE outbound_replies
  ALTER COLUMN channel SET NOT NULL;

ALTER TABLE provider_links
  DROP CONSTRAINT IF EXISTS provider_links_provider_external_id_key;

ALTER TABLE messages
  DROP CONSTRAINT IF EXISTS messages_provider_provider_message_id_key;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'provider_links_provider_channel_external_id_key'
      AND conrelid = 'provider_links'::regclass
  ) THEN
    ALTER TABLE provider_links
      ADD CONSTRAINT provider_links_provider_channel_external_id_key
      UNIQUE (provider, channel, external_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'messages_provider_channel_provider_message_id_key'
      AND conrelid = 'messages'::regclass
  ) THEN
    ALTER TABLE messages
      ADD CONSTRAINT messages_provider_channel_provider_message_id_key
      UNIQUE (provider, channel, provider_message_id);
  END IF;
END;
$$;

-- Rollback recipe (commented; run only after the duplicate-precheck below is empty).
-- SELECT provider, external_id, COUNT(*) FROM provider_links
--   GROUP BY provider, external_id HAVING COUNT(*) > 1;
-- SELECT provider, provider_message_id, COUNT(*) FROM messages
--   WHERE provider_message_id IS NOT NULL
--   GROUP BY provider, provider_message_id HAVING COUNT(*) > 1;
-- If both prechecks return no rows:
-- ALTER TABLE provider_links DROP CONSTRAINT IF EXISTS provider_links_provider_channel_external_id_key;
-- ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_provider_channel_provider_message_id_key;
-- ALTER TABLE provider_links ADD CONSTRAINT provider_links_provider_external_id_key UNIQUE (provider, external_id);
-- ALTER TABLE messages ADD CONSTRAINT messages_provider_provider_message_id_key UNIQUE (provider, provider_message_id);
-- ALTER TABLE provider_links DROP COLUMN channel;
-- ALTER TABLE messages DROP COLUMN channel;
-- ALTER TABLE outbound_replies DROP COLUMN channel;
