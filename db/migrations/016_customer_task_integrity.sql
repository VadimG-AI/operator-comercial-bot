ALTER TABLE conversations
  ADD CONSTRAINT conversations_id_contact_id_unique
    UNIQUE (id, contact_id);

ALTER TABLE orders
  ADD CONSTRAINT orders_id_conversation_id_unique
    UNIQUE (id, conversation_id);

ALTER TABLE customer_tasks
  ADD CONSTRAINT customer_tasks_order_requires_conversation_check
    CHECK (order_id IS NULL OR conversation_id IS NOT NULL),
  ADD CONSTRAINT customer_tasks_conversation_contact_fk
    FOREIGN KEY (conversation_id, contact_id)
    REFERENCES conversations (id, contact_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT customer_tasks_order_conversation_fk
    FOREIGN KEY (order_id, conversation_id)
    REFERENCES orders (id, conversation_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT customer_tasks_next_step_nonblank_strict_check
    CHECK (next_step IS NULL OR next_step ~ '[^[:space:]]'),
  ADD CONSTRAINT customer_tasks_result_nonblank_strict_check
    CHECK (result IS NULL OR result ~ '[^[:space:]]'),
  ADD CONSTRAINT customer_tasks_creator_id_nonblank_strict_check
    CHECK (creator_id IS NULL OR creator_id ~ '[^[:space:]]');

ALTER TABLE call_attempts
  ADD CONSTRAINT call_attempts_result_nonblank_strict_check
    CHECK (result ~ '[^[:space:]]'),
  ADD CONSTRAINT call_attempts_next_step_nonblank_strict_check
    CHECK (next_step IS NULL OR next_step ~ '[^[:space:]]');
