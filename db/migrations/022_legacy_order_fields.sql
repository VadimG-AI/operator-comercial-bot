-- Testul B04 pe 20 de comenzi: clientul comenzii, sursa și varianta pe linie,
-- statusul și curierul brute, dovada rândului sursă și istoricul statusului.
ALTER TABLE orders
  ADD COLUMN contact_id uuid
    REFERENCES contacts(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD COLUMN legacy_status text,
  ADD COLUMN courier text,
  ADD COLUMN courier_raw text,
  ADD COLUMN page_raw text,
  ADD CONSTRAINT orders_courier_allowed
    CHECK (
      courier IS NULL
      OR courier IN ('qcn', 'nova_post', 'posta_moldovei', 'fan_courier', 'evs_curier')
    );

CREATE INDEX orders_contact_id_idx ON orders (contact_id);

ALTER TABLE order_lines
  ADD COLUMN line_no integer,
  ADD COLUMN source_code text,
  ADD COLUMN variant text,
  ADD CONSTRAINT order_lines_line_no_positive
    CHECK (line_no IS NULL OR line_no > 0),
  ADD CONSTRAINT order_lines_source_code_non_empty
    CHECK (source_code IS NULL OR source_code ~ '[^[:space:]]'),
  ADD CONSTRAINT order_lines_variant_non_empty
    CHECK (variant IS NULL OR variant ~ '[^[:space:]]');

CREATE UNIQUE INDEX order_lines_order_line_no_unique_idx
  ON order_lines (order_id, line_no)
  WHERE line_no IS NOT NULL;

CREATE TABLE legacy_import_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL,
  source_order_id text NOT NULL,
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  source_fingerprint text NOT NULL CHECK (source_fingerprint ~ '[^[:space:]]'),
  raw jsonb NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, source_order_id)
);

CREATE UNIQUE INDEX exceptions_open_order_code_unique_idx
  ON exceptions (order_id, code)
  WHERE status = 'open' AND order_id IS NOT NULL AND code LIKE 'legacy_%';

CREATE TABLE order_status_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  old_status text,
  new_status text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX order_status_events_order_id_idx
  ON order_status_events (order_id, id);

INSERT INTO order_status_events (order_id, old_status, new_status, recorded_at)
SELECT id, NULL, status, created_at
FROM orders;

CREATE FUNCTION record_order_status_event()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO order_status_events (order_id, old_status, new_status)
    VALUES (NEW.id, NULL, NEW.status);
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO order_status_events (order_id, old_status, new_status)
    VALUES (NEW.id, OLD.status, NEW.status);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER orders_status_event_after_write
AFTER INSERT OR UPDATE OF status ON orders
FOR EACH ROW
EXECUTE FUNCTION record_order_status_event();

-- Ștergerea rămâne posibilă numai în cascadă, odată cu comanda.
CREATE FUNCTION block_order_status_event_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'order_status_events_append_only';
END;
$$;

CREATE TRIGGER order_status_events_append_only
BEFORE UPDATE OR DELETE ON order_status_events
FOR EACH ROW
EXECUTE FUNCTION block_order_status_event_change();
