CREATE TABLE shadow_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  inbound_message_id uuid NOT NULL UNIQUE REFERENCES messages(id),
  model text NOT NULL,
  prompt_version text NOT NULL,
  proposed_reply text NOT NULL,
  decision jsonb NOT NULL,
  source_ids jsonb NOT NULL,
  safety_decision jsonb NOT NULL,
  order_draft jsonb NOT NULL,
  input_tokens integer NOT NULL CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL CHECK (output_tokens >= 0),
  total_tokens integer NOT NULL CHECK (total_tokens >= 0),
  hard_failure boolean NOT NULL,
  owner_score numeric(5, 2),
  correction text,
  status text NOT NULL DEFAULT 'pending_owner_review'
    CHECK (status IN ('pending_owner_review', 'reviewed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz
);

CREATE INDEX shadow_reviews_created_at_idx
  ON shadow_reviews (created_at, id);
