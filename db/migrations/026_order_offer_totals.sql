ALTER TABLE order_lines
  ADD COLUMN offer_total numeric(12, 2)
  CHECK (offer_total IS NULL OR offer_total >= 0);

CREATE OR REPLACE FUNCTION derive_order_total_from_lines()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.total_amount := COALESCE(
    (
      SELECT SUM(COALESCE(line.offer_total, line.quantity * line.unit_price))
      FROM order_lines AS line
      WHERE line.order_id = NEW.id
    ),
    0
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION recalculate_orders_after_line_change()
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
      SELECT SUM(COALESCE(line.offer_total, line.quantity * line.unit_price))
      FROM order_lines AS line
      WHERE line.order_id = order_record.id
    ),
    0
  )
  WHERE order_record.id = ANY (affected_order_ids);

  RETURN NULL;
END;
$$;
