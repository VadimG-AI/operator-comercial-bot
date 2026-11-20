ALTER TABLE outbound_replies
  ADD COLUMN approved_body text;

CREATE TABLE reply_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reply_id uuid NOT NULL REFERENCES outbound_replies(id),
  actor_id text NOT NULL,
  original_body_hash text NOT NULL,
  edited_body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX reply_approvals_reply_idx
  ON reply_approvals (reply_id, created_at DESC);
