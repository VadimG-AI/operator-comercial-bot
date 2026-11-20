CREATE TABLE message_retention_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid NOT NULL UNIQUE REFERENCES messages(id),
  provider text NOT NULL,
  provider_message_id text,
  occurred_at timestamptz NOT NULL,
  body_sha256 text NOT NULL,
  pruned_at timestamptz NOT NULL
);

CREATE TRIGGER message_retention_log_immutable
BEFORE UPDATE OR DELETE ON message_retention_log
FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_mutation();
