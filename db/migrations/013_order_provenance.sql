ALTER TABLE orders
  ADD COLUMN channel text,
  ADD COLUMN created_by_type text,
  ADD COLUMN created_by_id text,
  ADD COLUMN occurred_at timestamptz;

UPDATE orders
SET channel = source,
    created_by_type = 'legacy',
    created_by_id = NULL,
    occurred_at = created_at;

UPDATE orders
SET page = NULL
WHERE page IS NOT NULL AND page !~ '[^[:space:]]';

ALTER TABLE orders
  ALTER COLUMN channel SET NOT NULL,
  ALTER COLUMN created_by_type SET NOT NULL,
  ALTER COLUMN occurred_at SET NOT NULL;

ALTER TABLE orders
  ADD CONSTRAINT orders_source_non_empty
    CHECK (source ~ '[^[:space:]]'),
  ADD CONSTRAINT orders_channel_non_empty
    CHECK (channel ~ '[^[:space:]]'),
  ADD CONSTRAINT orders_created_by_type_allowed
    CHECK (created_by_type IN ('operator', 'ai', 'import', 'system', 'legacy')),
  ADD CONSTRAINT orders_created_by_id_non_empty
    CHECK (created_by_id IS NULL OR created_by_id ~ '[^[:space:]]'),
  ADD CONSTRAINT orders_operator_ai_require_creator_id
    CHECK (
      created_by_type NOT IN ('operator', 'ai')
      OR (created_by_id IS NOT NULL AND created_by_id ~ '[^[:space:]]')
    ),
  ADD CONSTRAINT orders_page_non_empty_when_present
    CHECK (page IS NULL OR page ~ '[^[:space:]]');
