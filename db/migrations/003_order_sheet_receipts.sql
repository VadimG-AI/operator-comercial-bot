ALTER TABLE orders
  ADD COLUMN sheet_status text NOT NULL DEFAULT 'pending'
    CHECK (sheet_status IN ('pending', 'writing', 'written', 'retry', 'needs_operator')),
  ADD COLUMN sheet_row_numbers integer[],
  ADD COLUMN sheet_last_error_code text,
  ADD COLUMN sheet_written_at timestamptz;
