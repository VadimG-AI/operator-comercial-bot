ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS sales_stage text,
  ADD COLUMN IF NOT EXISTS sales_stage_source_message_id uuid REFERENCES messages(id),
  ADD COLUMN IF NOT EXISTS sales_stage_updated_at timestamptz;

CREATE TABLE IF NOT EXISTS conversation_draft_windows (
  conversation_id uuid PRIMARY KEY REFERENCES conversations(id),
  generation bigint NOT NULL DEFAULT 1 CHECK (generation > 0),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'generating', 'closed')),
  first_inbound_at timestamptz NOT NULL,
  latest_inbound_at timestamptz NOT NULL,
  latest_inbound_message_id uuid NOT NULL REFERENCES messages(id),
  due_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS conversation_draft_windows_open_due_idx
  ON conversation_draft_windows (due_at, conversation_id)
  WHERE status = 'open';

CREATE TABLE IF NOT EXISTS conversation_sales_stage_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  sales_stage text NOT NULL CHECK (btrim(sales_stage) <> ''),
  source_inbound_message_id uuid NOT NULL REFERENCES messages(id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS conversation_sales_stage_events_read_idx
  ON conversation_sales_stage_events (conversation_id, recorded_at DESC, id DESC);

CREATE OR REPLACE FUNCTION prevent_conversation_sales_stage_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'conversation_sales_stage_events are append-only';
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger
    WHERE tgrelid = 'conversation_sales_stage_events'::regclass
      AND tgname = 'conversation_sales_stage_events_append_only'
      AND NOT tgisinternal
  ) THEN
    EXECUTE 'CREATE TRIGGER conversation_sales_stage_events_append_only
      BEFORE UPDATE OR DELETE ON conversation_sales_stage_events
      FOR EACH ROW EXECUTE FUNCTION prevent_conversation_sales_stage_event_mutation()';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION operator_handoff_safe_flags_valid(flags jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  entry record;
  flag_text text;
BEGIN
  IF jsonb_typeof(flags) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;

  FOR entry IN SELECT key, value FROM jsonb_each(flags) LOOP
    IF entry.key IN (
      'urgent',
      'hasAttachment',
      'requiresOrderLookup',
      'requiresProductIdentification',
      'orderWriteEnabled'
    ) THEN
      IF jsonb_typeof(entry.value) IS DISTINCT FROM 'boolean' THEN
        RETURN false;
      END IF;
    ELSIF entry.key = 'source' THEN
      IF jsonb_typeof(entry.value) IS DISTINCT FROM 'string' THEN
        RETURN false;
      END IF;
      flag_text := entry.value #>> '{}';
      IF flag_text NOT IN ('deterministic_rule', 'model', 'validator', 'system') THEN
        RETURN false;
      END IF;
    ELSIF entry.key = 'language' THEN
      IF jsonb_typeof(entry.value) IS DISTINCT FROM 'string' THEN
        RETURN false;
      END IF;
      flag_text := entry.value #>> '{}';
      IF flag_text NOT IN ('RO', 'RU', 'OTHER') THEN
        RETURN false;
      END IF;
    ELSE
      RETURN false;
    END IF;
  END LOOP;

  RETURN true;
END;
$$;

CREATE TABLE IF NOT EXISTS operator_handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  source_inbound_message_id uuid REFERENCES messages(id),
  source_reply_id uuid REFERENCES outbound_replies(id),
  reason_code text NOT NULL CHECK (reason_code IN (
    'complaint',
    'human_request',
    'context_has_attachments',
    'change_order',
    'logistics',
    'collaboration',
    'unsupported_language',
    'medical',
    'order_confirmation_requires_operator',
    'validator_failed',
    'knowledge_evidence_invalid',
    'contradictory_source',
    'contradictory_offer',
    'unresolved_context',
    'unverified_origin',
    'ai_handoff',
    'unknown'
  )),
  recommended_action_code text NOT NULL CHECK (recommended_action_code IN (
    'review_complaint',
    'take_conversation',
    'review_attachment_and_reply',
    'review_existing_order',
    'check_delivery_status',
    'route_to_owner',
    'reply_manually',
    'review_sensitive_question',
    'register_order_in_crm',
    'verify_product_facts_and_reply',
    'identify_product_and_offer',
    'inspect_conversation'
  )),
  safe_flags jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(safe_flags) = 'object'),
  CONSTRAINT operator_handoffs_safe_flags_allowlist_check
    CHECK (operator_handoff_safe_flags_valid(safe_flags)),
  status text NOT NULL DEFAULT 'open' CHECK (btrim(status) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'operator_handoffs'::regclass
      AND conname = 'operator_handoffs_safe_flags_allowlist_check'
  ) THEN
    EXECUTE 'ALTER TABLE operator_handoffs
      ADD CONSTRAINT operator_handoffs_safe_flags_allowlist_check
      CHECK (operator_handoff_safe_flags_valid(safe_flags)) NOT VALID';
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS operator_handoffs_conversation_read_idx
  ON operator_handoffs (conversation_id, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION prevent_operator_handoff_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'operator_handoffs are append-only';
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger
    WHERE tgrelid = 'operator_handoffs'::regclass
      AND tgname = 'operator_handoffs_append_only'
      AND NOT tgisinternal
  ) THEN
    EXECUTE 'CREATE TRIGGER operator_handoffs_append_only
      BEFORE UPDATE OR DELETE ON operator_handoffs
      FOR EACH ROW EXECUTE FUNCTION prevent_operator_handoff_mutation()';
  END IF;
END;
$$;

ALTER TABLE shadow_reviews
  ADD COLUMN IF NOT EXISTS knowledge_version text NOT NULL DEFAULT 'legacy';

ALTER TABLE outbound_replies
  ADD COLUMN IF NOT EXISTS knowledge_version text NOT NULL DEFAULT 'legacy';

CREATE TABLE IF NOT EXISTS runtime_knowledge_state (
  singleton_key smallint PRIMARY KEY CHECK (singleton_key = 1),
  knowledge_version text NOT NULL CHECK (knowledge_version ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
