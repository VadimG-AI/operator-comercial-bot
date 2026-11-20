INSERT INTO runtime_switches (key, enabled)
VALUES ('SENDPULSE_CLEANUP', false), ('SENDPULSE_DELETION_APPROVED', false)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE sendpulse_cleanup_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mode text NOT NULL CHECK (mode IN ('dry-run', 'execute')),
  usage jsonb NOT NULL,
  eligible_provider_ids jsonb NOT NULL,
  deleted_provider_ids jsonb NOT NULL,
  candidate_decisions jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
