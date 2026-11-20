CREATE TABLE IF NOT EXISTS knowledge_replacement_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  inbound_message_id uuid NOT NULL REFERENCES messages(id),
  knowledge_version text NOT NULL CHECK (knowledge_version ~ '^[0-9a-f]{64}$'),
  generation bigint NOT NULL CHECK (generation > 0),
  status text NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'completed', 'obsolete')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  obsolete_at timestamptz,
  CONSTRAINT knowledge_replacement_attempts_identity_key
    UNIQUE (conversation_id, inbound_message_id, knowledge_version),
  CONSTRAINT knowledge_replacement_attempts_terminal_timestamp_check
    CHECK (
      (status = 'completed' AND completed_at IS NOT NULL AND obsolete_at IS NULL)
      OR (status = 'obsolete' AND obsolete_at IS NOT NULL AND completed_at IS NULL)
      OR (status = 'scheduled' AND completed_at IS NULL AND obsolete_at IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS knowledge_replacement_attempts_status_idx
  ON knowledge_replacement_attempts (status, updated_at)
  WHERE status = 'scheduled';
