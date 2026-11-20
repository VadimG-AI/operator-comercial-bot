import type { Pool, PoolClient } from "pg";

export type CustomerTaskType =
  | "call"
  | "follow_up"
  | "order_check"
  | "complaint"
  | "other";

export type CustomerTaskStatus =
  | "open"
  | "in_progress"
  | "completed"
  | "cancelled";

export type CustomerTaskCreatorType =
  | "operator"
  | "ai"
  | "import"
  | "system"
  | "legacy";

export interface CustomerTaskRow {
  id: string;
  contact_id: string;
  conversation_id: string | null;
  order_id: string | null;
  task_type: CustomerTaskType;
  status: CustomerTaskStatus;
  due_at: Date;
  next_step: string | null;
  result: string | null;
  creator_type: CustomerTaskCreatorType;
  creator_id: string | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface CallAttemptRow {
  id: string;
  task_id: string;
  attempt_number: number;
  started_at: Date;
  ended_at: Date | null;
  result: string;
  next_step: string | null;
  created_at: Date;
}

export interface CreateCustomerTaskInput {
  contactId: string;
  conversationId?: string | null;
  orderId?: string | null;
  taskType: CustomerTaskType;
  dueAt: Date;
  nextStep: string;
  creatorType: CustomerTaskCreatorType;
  creatorId?: string | null;
}

export interface RecordCallAttemptInput {
  taskId: string;
  startedAt: Date;
  endedAt?: Date | null;
  result: string;
  nextStep?: string | null;
}

export interface CompleteCustomerTaskInput {
  taskId: string;
  result: string;
  completedAt?: Date | null;
  nextStep?: string | null;
}

interface CustomerTaskRepository {
  createTask(input: CreateCustomerTaskInput): Promise<CustomerTaskRow>;
  recordCallAttempt(input: RecordCallAttemptInput): Promise<CallAttemptRow>;
  completeTask(input: CompleteCustomerTaskInput): Promise<CustomerTaskRow>;
}

async function inTransaction<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await client.query("BEGIN");
    transactionStarted = true;
    const result = await operation(client);
    await client.query("COMMIT");
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) {
      await client.query("ROLLBACK");
    }
    throw error;
  } finally {
    client.release();
  }
}

export function createCustomerTaskRepository(pool: Pool): CustomerTaskRepository {
  return {
    async createTask(input: CreateCustomerTaskInput): Promise<CustomerTaskRow> {
      return inTransaction(pool, async (client) => {
        if (input.orderId != null && input.conversationId == null) {
          throw new Error("customer_task_order_requires_conversation");
        }

        const contact = await client.query<{ id: string }>(
          "SELECT id FROM contacts WHERE id = $1 FOR UPDATE",
          [input.contactId],
        );
        if (contact.rowCount === 0) {
          throw new Error("customer_task_contact_not_found");
        }

        if (input.conversationId != null) {
          const conversation = await client.query<{ contact_id: string | null }>(
            "SELECT contact_id FROM conversations WHERE id = $1 FOR UPDATE",
            [input.conversationId],
          );
          const row = conversation.rows[0];
          if (row === undefined) {
            throw new Error("customer_task_conversation_not_found");
          }
          if (row.contact_id !== input.contactId) {
            throw new Error("customer_task_conversation_contact_mismatch");
          }
        }

        if (input.orderId != null) {
          const order = await client.query<{ conversation_id: string | null }>(
            "SELECT conversation_id FROM orders WHERE id = $1 FOR UPDATE",
            [input.orderId],
          );
          const row = order.rows[0];
          if (row === undefined) {
            throw new Error("customer_task_order_not_found");
          }
          if (row.conversation_id !== input.conversationId) {
            throw new Error("customer_task_order_conversation_mismatch");
          }
        }

        const result = await client.query<CustomerTaskRow>(
          `INSERT INTO customer_tasks
             (contact_id, conversation_id, order_id, task_type, due_at,
              next_step, creator_type, creator_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING *`,
          [
            input.contactId,
            input.conversationId ?? null,
            input.orderId ?? null,
            input.taskType,
            input.dueAt,
            input.nextStep,
            input.creatorType,
            input.creatorId ?? null,
          ],
        );
        return result.rows[0]!;
      });
    },

    async recordCallAttempt(input: RecordCallAttemptInput): Promise<CallAttemptRow> {
      return inTransaction(pool, async (client) => {
        const task = await client.query<{ id: string }>(
          "SELECT id FROM customer_tasks WHERE id = $1 FOR UPDATE",
          [input.taskId],
        );
        if (task.rowCount === 0) {
          throw new Error("customer_task_not_found");
        }

        const latest = await client.query<{ max_attempt_number: number }>(
          `SELECT COALESCE(MAX(attempt_number), 0)::int AS max_attempt_number
             FROM call_attempts WHERE task_id = $1`,
          [input.taskId],
        );
        const attemptNumber = latest.rows[0]!.max_attempt_number + 1;

        const result = await client.query<CallAttemptRow>(
          `INSERT INTO call_attempts
             (task_id, attempt_number, started_at, ended_at, result, next_step)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING *`,
          [
            input.taskId,
            attemptNumber,
            input.startedAt,
            input.endedAt ?? null,
            input.result,
            input.nextStep ?? null,
          ],
        );
        return result.rows[0]!;
      });
    },

    async completeTask(input: CompleteCustomerTaskInput): Promise<CustomerTaskRow> {
      return inTransaction(pool, async (client) => {
        const task = await client.query<{ id: string }>(
          "SELECT id FROM customer_tasks WHERE id = $1 FOR UPDATE",
          [input.taskId],
        );
        if (task.rowCount === 0) {
          throw new Error("customer_task_not_found");
        }

        const result = await client.query<CustomerTaskRow>(
          `UPDATE customer_tasks
              SET status = 'completed', result = $2,
                  completed_at = COALESCE($3, now()), next_step = $4,
                  updated_at = now()
            WHERE id = $1
            RETURNING *`,
          [input.taskId, input.result, input.completedAt ?? null, input.nextStep ?? null],
        );
        return result.rows[0]!;
      });
    },
  };
}
