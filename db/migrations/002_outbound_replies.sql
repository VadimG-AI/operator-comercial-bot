CREATE TABLE outbound_replies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  recipient_id text NOT NULL,
  body text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'sending', 'sent', 'suppressed', 'retry')),
  effect_key text NOT NULL UNIQUE,
  provider_message_id text UNIQUE,
  last_error_code text,
  approved_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX outbound_replies_conversation_pending_idx
  ON outbound_replies (conversation_id, created_at)
  WHERE status IN ('pending', 'approved', 'retry');
