CREATE TABLE deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE
    REFERENCES orders(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  courier text NOT NULL
    CHECK (courier IN ('qcn', 'nova_post', 'posta_moldovei', 'fan_courier', 'evs_curier')),
  external_code text,
  status text NOT NULL DEFAULT 'handed_to_courier'
    CHECK (status IN ('handed_to_courier', 'delivered', 'physically_returned')),
  handed_over_at timestamptz NOT NULL,
  contact_result text
    CHECK (contact_result IS NULL OR contact_result IN ('answered', 'no_answer', 'postponed', 'refused')),
  next_attempt_at timestamptz,
  courier_comment text,
  last_event_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deliveries_external_code_nonblank_check
    CHECK (external_code IS NULL OR external_code ~ '[^[:space:]]'),
  CONSTRAINT deliveries_courier_comment_nonblank_check
    CHECK (courier_comment IS NULL OR courier_comment ~ '[^[:space:]]'),
  CONSTRAINT deliveries_qcn_follow_up_check
    CHECK (
      courier = 'qcn'
      OR (contact_result IS NULL AND next_attempt_at IS NULL AND courier_comment IS NULL)
    )
);

CREATE INDEX deliveries_status_last_event_at_idx
  ON deliveries (status, last_event_at);

CREATE UNIQUE INDEX deliveries_courier_external_code_unique_idx
  ON deliveries (courier, external_code)
  WHERE external_code IS NOT NULL;

CREATE TABLE delivery_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL
    REFERENCES deliveries(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  event_type text NOT NULL
    CHECK (event_type IN ('handed_over', 'delivery_attempt', 'delivered', 'physically_returned', 'external_update')),
  occurred_at timestamptz NOT NULL,
  attempt_number integer,
  contact_result text
    CHECK (contact_result IS NULL OR contact_result IN ('answered', 'no_answer', 'postponed', 'refused')),
  next_attempt_at timestamptz,
  comment text,
  source_type text NOT NULL
    CHECK (source_type IN ('operator', 'system', 'import', 'legacy')),
  source_id text,
  external_event_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT delivery_events_attempt_fields_check
    CHECK (
      (
        event_type = 'delivery_attempt'
        AND attempt_number IS NOT NULL
        AND attempt_number > 0
        AND contact_result IS NOT NULL
      )
      OR (
        event_type <> 'delivery_attempt'
        AND attempt_number IS NULL
        AND contact_result IS NULL
      )
    ),
  CONSTRAINT delivery_events_next_attempt_check
    CHECK (
      next_attempt_at IS NULL
      OR (event_type = 'delivery_attempt' AND next_attempt_at >= occurred_at)
    ),
  CONSTRAINT delivery_events_comment_nonblank_check
    CHECK (comment IS NULL OR comment ~ '[^[:space:]]'),
  CONSTRAINT delivery_events_source_id_nonblank_check
    CHECK (source_id IS NULL OR source_id ~ '[^[:space:]]'),
  CONSTRAINT delivery_events_operator_source_id_check
    CHECK (
      source_type <> 'operator'
      OR (source_id IS NOT NULL AND source_id ~ '[^[:space:]]')
    ),
  CONSTRAINT delivery_events_external_event_key_nonblank_check
    CHECK (external_event_key IS NULL OR external_event_key ~ '[^[:space:]]')
);

CREATE UNIQUE INDEX delivery_events_delivery_attempt_number_unique_idx
  ON delivery_events (delivery_id, attempt_number)
  WHERE attempt_number IS NOT NULL;

CREATE UNIQUE INDEX delivery_events_external_event_key_unique_idx
  ON delivery_events (external_event_key)
  WHERE external_event_key IS NOT NULL;

CREATE FUNCTION prevent_delivery_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'delivery_events rows are immutable';
END;
$$;

CREATE TRIGGER delivery_events_immutable
BEFORE UPDATE OR DELETE ON delivery_events
FOR EACH ROW EXECUTE FUNCTION prevent_delivery_event_mutation();
