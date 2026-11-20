CREATE TABLE IF NOT EXISTS conversation_offer_snapshots (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  product_name text NOT NULL CHECK (btrim(product_name) <> ''),
  product_skus jsonb NOT NULL CHECK (
    jsonb_typeof(product_skus) = 'array' AND jsonb_array_length(product_skus) > 0
  ),
  offers jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(offers) = 'array'),
  bundles jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(bundles) = 'array'),
  currency text NOT NULL DEFAULT 'MDL' CHECK (currency = 'MDL'),
  source_kind text NOT NULL CHECK (
    source_kind IN ('ad', 'landing', 'comment', 'page_message', 'customer_correction')
  ),
  source_id text NOT NULL CHECK (btrim(source_id) <> ''),
  source_message_id text,
  source_observed_at timestamptz NOT NULL,
  change_reason text NOT NULL CHECK (
    change_reason IN (
      'initial_verified',
      'verified_new_offer',
      'explicit_customer_correction',
      'verified_backfill'
    )
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, version),
  CONSTRAINT conversation_offer_snapshots_exact_offer_check CHECK (
    jsonb_array_length(offers) > 0 OR jsonb_array_length(bundles) > 0
  )
);

CREATE INDEX IF NOT EXISTS conversation_offer_snapshots_current_idx
  ON conversation_offer_snapshots (conversation_id, version DESC);
