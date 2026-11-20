CREATE TABLE inventory_balances (
  sku text NOT NULL REFERENCES products(sku) ON UPDATE RESTRICT ON DELETE RESTRICT,
  stock_state text NOT NULL
    CHECK (stock_state IN ('available', 'reserved', 'at_courier', 'physically_received', 'scrapped')),
  quantity integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sku, stock_state)
);

CREATE TABLE inventory_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sku text NOT NULL REFERENCES products(sku) ON UPDATE RESTRICT ON DELETE RESTRICT,
  order_id uuid REFERENCES orders(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  delivery_id uuid REFERENCES deliveries(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  movement_type text NOT NULL CHECK (movement_type IN (
    'initial_stock', 'reserve', 'release_reservation', 'handover_to_courier',
    'delivered', 'receive_return', 'make_available', 'scrap'
  )),
  from_state text,
  to_state text,
  quantity integer NOT NULL CHECK (quantity > 0),
  actor_type text NOT NULL CHECK (actor_type IN ('operator', 'system', 'import', 'legacy')),
  actor_id text,
  source_type text NOT NULL CHECK (source_type IN ('manual', 'system', 'import', 'legacy')),
  source_id text NOT NULL CHECK (source_id ~ '[^[:space:]]'),
  evidence_ref text CHECK (evidence_ref IS NULL OR evidence_ref ~ '[^[:space:]]'),
  occurred_at timestamptz NOT NULL,
  idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '[^[:space:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_movements_actor_id_nonblank_check
    CHECK (actor_id IS NULL OR actor_id ~ '[^[:space:]]'),
  CONSTRAINT inventory_movements_operator_actor_id_check
    CHECK (actor_type <> 'operator' OR actor_id IS NOT NULL),
  CONSTRAINT inventory_movements_state_shape_check
    CHECK (
      (movement_type = 'initial_stock' AND from_state IS NULL AND to_state = 'available')
      OR (movement_type = 'reserve' AND from_state = 'available' AND to_state = 'reserved')
      OR (movement_type = 'release_reservation' AND from_state = 'reserved' AND to_state = 'available')
      OR (movement_type = 'handover_to_courier' AND from_state = 'reserved' AND to_state = 'at_courier')
      OR (movement_type = 'delivered' AND from_state = 'at_courier' AND to_state IS NULL)
      OR (movement_type = 'receive_return' AND from_state = 'at_courier' AND to_state = 'physically_received')
      OR (movement_type = 'make_available' AND from_state = 'physically_received' AND to_state = 'available')
      OR (movement_type = 'scrap' AND from_state IN ('available', 'physically_received') AND to_state = 'scrapped')
    ),
  CONSTRAINT inventory_movements_relation_shape_check
    CHECK (
      (movement_type = 'initial_stock' AND order_id IS NULL AND delivery_id IS NULL)
      OR (movement_type IN ('reserve', 'release_reservation') AND order_id IS NOT NULL AND delivery_id IS NULL)
      OR (movement_type IN ('handover_to_courier', 'delivered', 'receive_return') AND order_id IS NOT NULL AND delivery_id IS NOT NULL)
      OR (movement_type IN ('make_available', 'scrap') AND (delivery_id IS NULL OR order_id IS NOT NULL))
    )
);

CREATE INDEX inventory_movements_sku_occurred_at_idx
  ON inventory_movements (sku, occurred_at, created_at);

CREATE INDEX inventory_movements_order_id_idx
  ON inventory_movements (order_id) WHERE order_id IS NOT NULL;

CREATE TABLE inventory_change_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id uuid NOT NULL REFERENCES inventory_movements(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  entity_type text NOT NULL CHECK (entity_type = 'inventory_balance'),
  entity_id text NOT NULL CHECK (entity_id ~ '[^[:space:]]'),
  field_name text NOT NULL CHECK (field_name ~ '[^[:space:]]'),
  old_value jsonb NOT NULL,
  new_value jsonb NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('operator', 'system', 'import', 'legacy')),
  actor_id text,
  source_type text NOT NULL CHECK (source_type IN ('manual', 'system', 'import', 'legacy')),
  source_id text NOT NULL CHECK (source_id ~ '[^[:space:]]'),
  changed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_change_history_actor_id_nonblank_check
    CHECK (actor_id IS NULL OR actor_id ~ '[^[:space:]]'),
  CONSTRAINT inventory_change_history_operator_actor_id_check
    CHECK (actor_type <> 'operator' OR actor_id IS NOT NULL),
  UNIQUE (movement_id, field_name)
);

CREATE FUNCTION prevent_inventory_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'inventory history rows are immutable';
END;
$$;

CREATE TRIGGER inventory_movements_immutable
BEFORE UPDATE OR DELETE ON inventory_movements
FOR EACH ROW EXECUTE FUNCTION prevent_inventory_history_mutation();

CREATE TRIGGER inventory_change_history_immutable
BEFORE UPDATE OR DELETE ON inventory_change_history
FOR EACH ROW EXECUTE FUNCTION prevent_inventory_history_mutation();
