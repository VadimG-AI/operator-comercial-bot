ALTER TABLE conversations
  ADD COLUMN escalation_reason_code text,
  ADD COLUMN escalation_requested_at timestamptz,
  ADD COLUMN human_takeover_at timestamptz;

UPDATE conversations
SET escalation_reason_code = 'legacy_needs_operator',
    escalation_requested_at = updated_at
WHERE state = 'NEEDS_OPERATOR';

UPDATE conversations
SET escalation_reason_code = 'legacy_manual_takeover',
    escalation_requested_at = updated_at,
    human_takeover_at = updated_at
WHERE state = 'PRELUATA_MANUAL';

ALTER TABLE conversations
  ADD CONSTRAINT conversations_escalation_reason_nonblank_check
    CHECK (
      escalation_reason_code IS NULL
      OR btrim(escalation_reason_code) <> ''
    ),
  ADD CONSTRAINT conversations_escalation_reason_timestamp_pair_check
    CHECK (
      (escalation_reason_code IS NULL) = (escalation_requested_at IS NULL)
    ),
  ADD CONSTRAINT conversations_human_takeover_order_check
    CHECK (
      human_takeover_at IS NULL
      OR (
        escalation_requested_at IS NOT NULL
        AND human_takeover_at >= escalation_requested_at
      )
    ),
  ADD CONSTRAINT conversations_state_escalation_metadata_check
    CHECK (
      (
        state <> 'NEEDS_OPERATOR'
        OR (
          escalation_reason_code IS NOT NULL
          AND escalation_requested_at IS NOT NULL
          AND human_takeover_at IS NULL
        )
      )
      AND (
        state <> 'PRELUATA_MANUAL'
        OR (
          escalation_reason_code IS NOT NULL
          AND escalation_requested_at IS NOT NULL
          AND human_takeover_at IS NOT NULL
        )
      )
    );

CREATE INDEX IF NOT EXISTS conversations_contact_id_idx
  ON conversations (contact_id);

CREATE INDEX IF NOT EXISTS messages_conversation_id_idx
  ON messages (conversation_id);

CREATE INDEX IF NOT EXISTS orders_conversation_id_idx
  ON orders (conversation_id);

CREATE INDEX IF NOT EXISTS exceptions_conversation_id_idx
  ON exceptions (conversation_id);
