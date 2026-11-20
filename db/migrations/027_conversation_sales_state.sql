CREATE TABLE IF NOT EXISTS conversation_sales_state (
  conversation_id uuid PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  owner text NOT NULL DEFAULT 'ai'
    CHECK (owner IN ('ai', 'human', 'operator_required')),
  owner_source text NOT NULL DEFAULT 'system'
    CHECK (owner_source IN ('system', 'meta', 'dashboard', 'ai')),
  owner_until timestamptz,
  product_sku text,
  product_name text,
  product_source_id text,
  product_confidence numeric CHECK (
    product_confidence IS NULL OR (product_confidence >= 0 AND product_confidence <= 1)
  ),
  quantity integer CHECK (quantity IS NULL OR quantity > 0),
  accepted_offer_total numeric CHECK (
    accepted_offer_total IS NULL OR accepted_offer_total >= 0
  ),
  customer_name text,
  phone text,
  delivery_address text,
  delivery_method text,
  is_transnistria boolean NOT NULL DEFAULT false,
  confirmed_by_customer boolean NOT NULL DEFAULT false,
  last_inbound_message_id text,
  last_decision_id text,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_sales_state_owner_expiry_check CHECK (
    (owner = 'human' AND owner_source = 'meta' AND owner_until IS NOT NULL)
    OR (owner = 'human' AND owner_source = 'dashboard' AND owner_until IS NULL)
    OR (owner = 'ai' AND owner_source = 'system' AND owner_until IS NULL)
    OR (owner = 'operator_required' AND owner_source = 'ai' AND owner_until IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS conversation_sales_state_owner_expiry_idx
  ON conversation_sales_state (owner, owner_until)
  WHERE owner = 'human' AND owner_until IS NOT NULL;
