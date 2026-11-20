ALTER TABLE orders ADD COLUMN page text;

CREATE TABLE integration_cursors (
  provider text PRIMARY KEY,
  cursor_value timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
