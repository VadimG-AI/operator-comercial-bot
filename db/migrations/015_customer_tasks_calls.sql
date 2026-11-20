CREATE TABLE customer_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE RESTRICT,
  conversation_id uuid REFERENCES conversations(id) ON DELETE RESTRICT,
  order_id uuid REFERENCES orders(id) ON DELETE RESTRICT,
  task_type text NOT NULL
    CHECK (task_type IN ('call', 'follow_up', 'order_check', 'complaint', 'other')),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_progress', 'completed', 'cancelled')),
  due_at timestamptz NOT NULL,
  next_step text,
  result text,
  creator_type text NOT NULL
    CHECK (creator_type IN ('operator', 'ai', 'import', 'system', 'legacy')),
  creator_id text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_tasks_next_step_nonblank_check
    CHECK (next_step IS NULL OR btrim(next_step) <> ''),
  CONSTRAINT customer_tasks_active_next_step_check
    CHECK (
      status NOT IN ('open', 'in_progress')
      OR (next_step IS NOT NULL AND btrim(next_step) <> '')
    ),
  CONSTRAINT customer_tasks_result_nonblank_check
    CHECK (result IS NULL OR btrim(result) <> ''),
  CONSTRAINT customer_tasks_creator_id_nonblank_check
    CHECK (creator_id IS NULL OR btrim(creator_id) <> ''),
  CONSTRAINT customer_tasks_operator_ai_creator_id_check
    CHECK (
      creator_type NOT IN ('operator', 'ai')
      OR (creator_id IS NOT NULL AND btrim(creator_id) <> '')
    ),
  CONSTRAINT customer_tasks_completion_state_check
    CHECK (
      (
        status = 'completed'
        AND result IS NOT NULL
        AND btrim(result) <> ''
        AND completed_at IS NOT NULL
      )
      OR (status <> 'completed' AND completed_at IS NULL)
    )
);

CREATE INDEX customer_tasks_contact_id_idx
  ON customer_tasks (contact_id);

CREATE INDEX customer_tasks_conversation_id_idx
  ON customer_tasks (conversation_id);

CREATE INDEX customer_tasks_order_id_idx
  ON customer_tasks (order_id);

CREATE INDEX customer_tasks_active_status_due_at_idx
  ON customer_tasks (status, due_at)
  WHERE status IN ('open', 'in_progress');

CREATE TABLE call_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES customer_tasks(id) ON DELETE CASCADE,
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  result text NOT NULL CHECK (btrim(result) <> ''),
  next_step text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_attempts_task_attempt_number_key
    UNIQUE (task_id, attempt_number),
  CONSTRAINT call_attempts_time_order_check
    CHECK (ended_at IS NULL OR ended_at >= started_at),
  CONSTRAINT call_attempts_next_step_nonblank_check
    CHECK (next_step IS NULL OR btrim(next_step) <> '')
);
