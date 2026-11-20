ALTER TABLE shadow_reviews
  DROP CONSTRAINT IF EXISTS shadow_reviews_inbound_message_id_key;

CREATE UNIQUE INDEX IF NOT EXISTS shadow_reviews_inbound_knowledge_version_key
  ON shadow_reviews (inbound_message_id, knowledge_version);
