CREATE TABLE model_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model text NOT NULL,
  input_tokens integer NOT NULL CHECK (input_tokens >= 0),
  cached_input_tokens integer NOT NULL CHECK (cached_input_tokens >= 0),
  output_tokens integer NOT NULL CHECK (output_tokens >= 0),
  effect_key text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE alert_state (
  alert_key text PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('active', 'resolved')),
  last_notified_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE alert_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_key text NOT NULL,
  code text NOT NULL,
  severity text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'resolved')),
  created_at timestamptz NOT NULL DEFAULT now()
);
