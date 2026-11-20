ALTER TABLE orders
  ADD COLUMN idempotency_key text
  GENERATED ALWAYS AS (
    'order:v1:' ||
    length(source)::text || ':' || source || ':' ||
    CASE
      WHEN source_order_id IS NULL THEN 'uuid:' || id::text
      ELSE length(source_order_id)::text || ':' || source_order_id
    END
  ) STORED NOT NULL;

ALTER TABLE orders
  ADD CONSTRAINT orders_idempotency_key_key
  UNIQUE (idempotency_key);

UPDATE orders AS order_record
SET total_amount = COALESCE(
  (
    SELECT SUM(line.quantity * line.unit_price)
    FROM order_lines AS line
    WHERE line.order_id = order_record.id
  ),
  0
);

CREATE FUNCTION derive_order_total_from_lines()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.total_amount := COALESCE(
    (
      SELECT SUM(line.quantity * line.unit_price)
      FROM order_lines AS line
      WHERE line.order_id = NEW.id
    ),
    0
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_total_from_lines_before_write
BEFORE INSERT OR UPDATE ON orders
FOR EACH ROW
EXECUTE FUNCTION derive_order_total_from_lines();

CREATE FUNCTION lock_orders_for_line_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_order_id uuid;
  new_order_id uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_order_id := OLD.order_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_order_id := NEW.order_id;
  END IF;

  PERFORM order_record.id
  FROM orders AS order_record
  WHERE order_record.id = ANY (ARRAY[old_order_id, new_order_id])
  ORDER BY order_record.id
  FOR UPDATE;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER order_lines_lock_orders_before_write
BEFORE INSERT OR UPDATE OR DELETE ON order_lines
FOR EACH ROW
EXECUTE FUNCTION lock_orders_for_line_change();

CREATE FUNCTION recalculate_orders_after_line_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_order_ids uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    affected_order_ids := ARRAY[NEW.order_id];
  ELSIF TG_OP = 'DELETE' THEN
    affected_order_ids := ARRAY[OLD.order_id];
  ELSE
    affected_order_ids := ARRAY[OLD.order_id, NEW.order_id];
  END IF;

  UPDATE orders AS order_record
  SET total_amount = COALESCE(
    (
      SELECT SUM(line.quantity * line.unit_price)
      FROM order_lines AS line
      WHERE line.order_id = order_record.id
    ),
    0
  )
  WHERE order_record.id = ANY (affected_order_ids);

  RETURN NULL;
END;
$$;

CREATE TRIGGER order_lines_recalculate_orders_after_write
AFTER INSERT OR UPDATE OR DELETE ON order_lines
FOR EACH ROW
EXECUTE FUNCTION recalculate_orders_after_line_change();
