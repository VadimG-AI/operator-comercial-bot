CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL
    CHECK (provider IN ('qcn', 'nova_post', 'posta_moldovei', 'fan_courier', 'evs_curier')),
  external_payment_id text NOT NULL
    CHECK (external_payment_id ~ '[^[:space:]]'),
  source_document text NOT NULL
    CHECK (source_document ~ '[^[:space:]]'),
  external_delivery_code text
    CHECK (external_delivery_code IS NULL OR external_delivery_code ~ '[^[:space:]]'),
  received_at timestamptz NOT NULL,
  currency text NOT NULL DEFAULT 'MDL'
    CHECK (currency = 'MDL'),
  gross_amount numeric(12, 2) NOT NULL
    CHECK (gross_amount >= 0),
  commission_amount numeric(12, 2) NOT NULL
    CHECK (commission_amount >= 0 AND commission_amount <= gross_amount),
  net_amount numeric(12, 2)
    GENERATED ALWAYS AS (gross_amount - commission_amount) STORED,
  idempotency_key text NOT NULL UNIQUE
    CHECK (idempotency_key ~ '[^[:space:]]'),
  status text NOT NULL DEFAULT 'unmatched'
    CHECK (status IN ('unmatched', 'matched', 'exception')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payments_provider_source_document_external_payment_id_key
    UNIQUE (provider, source_document, external_payment_id)
);

CREATE INDEX payments_provider_external_delivery_code_idx
  ON payments (provider, external_delivery_code);

CREATE INDEX payments_status_received_at_idx
  ON payments (status, received_at);

CREATE TABLE payment_matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL UNIQUE
    REFERENCES payments(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  order_id uuid
    REFERENCES orders(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  delivery_id uuid
    REFERENCES deliveries(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  status text NOT NULL
    CHECK (status IN ('matched', 'exception')),
  difference_amount numeric(12, 2),
  reason_code text
    CHECK (reason_code IS NULL OR reason_code ~ '[^[:space:]]'),
  match_method text NOT NULL
    CHECK (match_method IN ('external_code_and_amount', 'manual_review')),
  actor_type text NOT NULL
    CHECK (actor_type IN ('system', 'operator')),
  actor_id text
    CHECK (actor_id IS NULL OR actor_id ~ '[^[:space:]]'),
  matched_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_matches_operator_actor_id_check
    CHECK (
      actor_type <> 'operator'
      OR (actor_id IS NOT NULL AND actor_id ~ '[^[:space:]]')
    ),
  CONSTRAINT payment_matches_matched_fields_check
    CHECK (
      status <> 'matched'
      OR (
        order_id IS NOT NULL
        AND delivery_id IS NOT NULL
        AND difference_amount IS NOT NULL
        AND difference_amount = 0
        AND reason_code IS NULL
        AND match_method = 'external_code_and_amount'
      )
    ),
  CONSTRAINT payment_matches_exception_fields_check
    CHECK (
      status <> 'exception'
      OR (
        reason_code IS NOT NULL
        AND (order_id IS NULL OR (delivery_id IS NOT NULL AND difference_amount IS NOT NULL))
      )
    )
);

CREATE FUNCTION prevent_payment_match_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment_matches rows are immutable';
END;
$$;

CREATE TRIGGER payment_matches_immutable
BEFORE UPDATE OR DELETE ON payment_matches
FOR EACH ROW EXECUTE FUNCTION prevent_payment_match_mutation();
