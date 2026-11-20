import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { createCustomerTaskRepository } from "../../src/db/customerTaskRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const repository = createCustomerTaskRepository(pool);
const dueAt = new Date("2026-11-02T10:00:00.000Z");
const startedAt = new Date("2026-10-31T08:00:00.000Z");

async function createContact(): Promise<string> {
  const result = await pool.query<{ id: string }>(
    "INSERT INTO contacts (display_name) VALUES ('Synthetic task customer') RETURNING id",
  );
  return result.rows[0]!.id;
}

async function createConversation(contactId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
    [contactId],
  );
  return result.rows[0]!.id;
}

async function createOrder(conversationId: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, status, channel, created_by_type,
        created_by_id, occurred_at, conversation_id)
     VALUES ('task-test', $1, 'draft', 'task-test', 'system', NULL, now(), $2)
     RETURNING id`,
    [`task-order:${randomUUID()}`, conversationId],
  );
  return result.rows[0]!.id;
}

async function createTask(contactId: string, overrides: {
  conversationId?: string | null;
  orderId?: string | null;
} = {}): Promise<string> {
  const task = await repository.createTask({
    contactId,
    taskType: "call",
    dueAt,
    nextStep: "Call the customer",
    creatorType: "operator",
    creatorId: "operator-test",
    ...overrides,
  });
  return task.id;
}

async function countTasks(): Promise<number> {
  const result = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM customer_tasks",
  );
  return result.rows[0]!.count;
}

async function countAttempts(taskId: string): Promise<number> {
  const result = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM call_attempts WHERE task_id = $1",
    [taskId],
  );
  return result.rows[0]!.count;
}

type DirectTaskInput = {
  contactId: string;
  conversationId?: string | null;
  orderId?: string | null;
  taskType?: string;
  status?: string;
  dueAt?: Date | null;
  nextStep?: string | null;
  result?: string | null;
  creatorType?: string;
  creatorId?: string | null;
  completedAt?: Date | null;
};

async function insertTaskDirect(input: DirectTaskInput): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO customer_tasks
       (contact_id, conversation_id, order_id, task_type, status, due_at,
        next_step, result, creator_type, creator_id, completed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id`,
    [
      input.contactId,
      input.conversationId ?? null,
      input.orderId ?? null,
      input.taskType ?? "call",
      input.status ?? "open",
      input.dueAt === undefined ? dueAt : input.dueAt,
      input.nextStep === undefined ? "Call the customer" : input.nextStep,
      input.result ?? null,
      input.creatorType ?? "operator",
      input.creatorId === undefined ? "operator-test" : input.creatorId,
      input.completedAt ?? null,
    ],
  );
  return result.rows[0]!.id;
}

type DirectAttemptInput = {
  taskId: string;
  attemptNumber?: number;
  startedAt?: Date;
  endedAt?: Date | null;
  result?: string;
  nextStep?: string | null;
};

async function insertAttemptDirect(input: DirectAttemptInput): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO call_attempts
       (task_id, attempt_number, started_at, ended_at, result, next_step)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      input.taskId,
      input.attemptNumber ?? 1,
      input.startedAt ?? startedAt,
      input.endedAt ?? null,
      input.result ?? "No answer",
      input.nextStep ?? null,
    ],
  );
  return result.rows[0]!.id;
}

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query(
    `TRUNCATE TABLE call_attempts, customer_tasks, order_lines, orders,
     exceptions, messages, conversations, contacts CASCADE`,
  );
});

afterAll(async () => {
  await pool.end();
});

describe("customer task repository", () => {
  test("direct SQL rejects a conversation belonging to another contact", async () => {
    const taskContactId = await createContact();
    const otherContactId = await createContact();
    const conversationId = await createConversation(otherContactId);

    await expect(
      insertTaskDirect({ contactId: taskContactId, conversationId }),
    ).rejects.toMatchObject({ code: "23503" });
  });

  test("direct SQL rejects an order without a conversation", async () => {
    const contactId = await createContact();
    const conversationId = await createConversation(contactId);
    const orderId = await createOrder(conversationId);

    await expect(insertTaskDirect({ contactId, orderId })).rejects.toMatchObject({
      code: "23514",
    });
  });

  test("direct SQL rejects an order from a different conversation", async () => {
    const contactId = await createContact();
    const taskConversationId = await createConversation(contactId);
    const orderConversationId = await createConversation(contactId);
    const orderId = await createOrder(orderConversationId);

    await expect(
      insertTaskDirect({ contactId, conversationId: taskConversationId, orderId }),
    ).rejects.toMatchObject({ code: "23503" });
  });

  test("blocks moving a conversation to a different contact after task creation", async () => {
    const contactId = await createContact();
    const otherContactId = await createContact();
    const conversationId = await createConversation(contactId);
    await createTask(contactId, { conversationId });

    await expect(
      pool.query("UPDATE conversations SET contact_id = $2 WHERE id = $1", [
        conversationId,
        otherContactId,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  test("blocks moving an order to a different conversation after task creation", async () => {
    const contactId = await createContact();
    const conversationId = await createConversation(contactId);
    const otherConversationId = await createConversation(contactId);
    const orderId = await createOrder(conversationId);
    await createTask(contactId, { conversationId, orderId });

    await expect(
      pool.query("UPDATE orders SET conversation_id = $2 WHERE id = $1", [
        orderId,
        otherConversationId,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  test("direct SQL rejects task next_step made only of tabs and newlines", async () => {
    const contactId = await createContact();

    await expect(
      insertTaskDirect({ contactId, nextStep: "\t\n" }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("direct SQL rejects task creator_id made only of tabs and newlines", async () => {
    const contactId = await createContact();

    await expect(
      insertTaskDirect({ contactId, creatorId: "\t\n" }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("createTask rejects next_step made only of tabs and newlines", async () => {
    const contactId = await createContact();

    await expect(
      repository.createTask({
        contactId,
        taskType: "call",
        dueAt,
        nextStep: "\t\n",
        creatorType: "system",
      }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(countTasks()).resolves.toBe(0);
  });

  test("createTask rejects creator_id made only of tabs and newlines", async () => {
    const contactId = await createContact();

    await expect(
      repository.createTask({
        contactId,
        taskType: "call",
        dueAt,
        nextStep: "Call the customer",
        creatorType: "operator",
        creatorId: "\t\n",
      }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(countTasks()).resolves.toBe(0);
  });

  test("direct SQL rejects call attempt result made only of tabs and newlines", async () => {
    const taskId = await createTask(await createContact());

    await expect(
      insertAttemptDirect({ taskId, result: "\t\n" }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("direct SQL rejects call attempt next_step made only of tabs and newlines", async () => {
    const taskId = await createTask(await createContact());

    await expect(
      insertAttemptDirect({ taskId, nextStep: "\t\n" }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("recordCallAttempt rejects result made only of tabs and newlines", async () => {
    const taskId = await createTask(await createContact());

    await expect(
      repository.recordCallAttempt({ taskId, startedAt, result: "\t\n" }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(countAttempts(taskId)).resolves.toBe(0);
  });

  test("recordCallAttempt rejects next_step made only of tabs and newlines", async () => {
    const taskId = await createTask(await createContact());

    await expect(
      repository.recordCallAttempt({
        taskId,
        startedAt,
        result: "No answer",
        nextStep: "\t\n",
      }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(countAttempts(taskId)).resolves.toBe(0);
  });

  test("completeTask rejects result made only of tabs and newlines", async () => {
    const taskId = await createTask(await createContact());

    await expect(
      repository.completeTask({ taskId, result: "\t\n" }),
    ).rejects.toMatchObject({ code: "23514" });
    const stored = await pool.query<{ status: string; completed_at: Date | null }>(
      "SELECT status, completed_at FROM customer_tasks WHERE id = $1",
      [taskId],
    );
    expect(stored.rows).toEqual([{ status: "open", completed_at: null }]);
  });

  test("creates a valid task linked to a contact", async () => {
    const contactId = await createContact();

    const task = await repository.createTask({
      contactId,
      taskType: "follow_up",
      dueAt,
      nextStep: "Confirm the customer's preferred delivery time",
      creatorType: "operator",
      creatorId: "operator-12",
    });

    expect(task).toMatchObject({
      contact_id: contactId,
      conversation_id: null,
      order_id: null,
      task_type: "follow_up",
      status: "open",
      due_at: dueAt,
      next_step: "Confirm the customer's preferred delivery time",
      creator_type: "operator",
      creator_id: "operator-12",
      result: null,
      completed_at: null,
    });
  });

  test("creates a task with a coherent conversation and order", async () => {
    const contactId = await createContact();
    const conversationId = await createConversation(contactId);
    const orderId = await createOrder(conversationId);

    const task = await repository.createTask({
      contactId,
      conversationId,
      orderId,
      taskType: "order_check",
      dueAt,
      nextStep: "Check the order status",
      creatorType: "system",
    });

    expect(task).toMatchObject({
      contact_id: contactId,
      conversation_id: conversationId,
      order_id: orderId,
      task_type: "order_check",
      status: "open",
      creator_type: "system",
      creator_id: null,
    });
  });

  test("rejects a missing contact and inserts no task", async () => {
    await expect(
      repository.createTask({
        contactId: randomUUID(),
        taskType: "call",
        dueAt,
        nextStep: "Call the customer",
        creatorType: "system",
      }),
    ).rejects.toThrow(/contact/i);

    await expect(countTasks()).resolves.toBe(0);
  });

  test("rejects a conversation belonging to another contact and inserts no task", async () => {
    const taskContactId = await createContact();
    const otherContactId = await createContact();
    const conversationId = await createConversation(otherContactId);

    await expect(
      repository.createTask({
        contactId: taskContactId,
        conversationId,
        taskType: "call",
        dueAt,
        nextStep: "Call the customer",
        creatorType: "system",
      }),
    ).rejects.toThrow(/conversation.*contact|contact.*conversation/i);

    await expect(countTasks()).resolves.toBe(0);
  });

  test("rejects an order without a conversation and inserts no task", async () => {
    const contactId = await createContact();
    const conversationId = await createConversation(contactId);
    const orderId = await createOrder(conversationId);

    await expect(
      repository.createTask({
        contactId,
        orderId,
        taskType: "call",
        dueAt,
        nextStep: "Call the customer",
        creatorType: "system",
      }),
    ).rejects.toThrow(/order.*conversation|conversation.*order/i);

    await expect(countTasks()).resolves.toBe(0);
  });

  test("rejects an order from another conversation and inserts no task", async () => {
    const contactId = await createContact();
    const taskConversationId = await createConversation(contactId);
    const otherConversationId = await createConversation(contactId);
    const orderId = await createOrder(otherConversationId);

    await expect(
      repository.createTask({
        contactId,
        conversationId: taskConversationId,
        orderId,
        taskType: "call",
        dueAt,
        nextStep: "Call the customer",
        creatorType: "system",
      }),
    ).rejects.toThrow(/order.*conversation|conversation.*order/i);

    await expect(countTasks()).resolves.toBe(0);
  });

  test.each([
    ["invalid task type", { taskType: "email" }, "23514"],
    ["invalid status", { status: "pending" }, "23514"],
    ["invalid creator type", { creatorType: "provider" }, "23514"],
    ["operator without creator id", { creatorId: null }, "23514"],
    ["AI without creator id", { creatorType: "ai", creatorId: null }, "23514"],
    ["blank creator id", { creatorId: "   " }, "23514"],
    ["blank next step", { nextStep: "   " }, "23514"],
    ["missing next step for open task", { nextStep: null }, "23514"],
    ["missing next step for in progress task", { status: "in_progress", nextStep: null }, "23514"],
    ["missing due date", { dueAt: null }, "23502"],
    ["completed task without result", { status: "completed", nextStep: null, completedAt: dueAt }, "23514"],
    ["completed task without completion time", { status: "completed", nextStep: null, result: "Done" }, "23514"],
    ["incomplete task with completion time", { completedAt: dueAt }, "23514"],
  ])("enforces task constraints: %s", async (_label, override, code) => {
    const contactId = await createContact();
    await expect(
      insertTaskDirect({ contactId, ...override }),
    ).rejects.toMatchObject({ code });
  });

  test("accepts all allowed task states and creator types", async () => {
    const contactId = await createContact();
    const validRows = [
      { taskType: "call", status: "open", creatorType: "operator", creatorId: "operator-1" },
      { taskType: "follow_up", status: "in_progress", creatorType: "ai", creatorId: "ai-1" },
      { taskType: "order_check", status: "completed", creatorType: "import", creatorId: null, nextStep: null, result: "Done", completedAt: dueAt },
      { taskType: "complaint", status: "cancelled", creatorType: "system", creatorId: null, nextStep: null },
      { taskType: "other", status: "cancelled", creatorType: "legacy", creatorId: null, nextStep: null },
    ];

    const ids: string[] = [];
    for (const row of validRows) {
      ids.push(await insertTaskDirect({ contactId, ...row }));
    }

    expect(ids).toHaveLength(5);
    await expect(countTasks()).resolves.toBe(5);
  });

  test("records call attempts with consecutive numbers", async () => {
    const taskId = await createTask(await createContact());

    const first = await repository.recordCallAttempt({
      taskId,
      startedAt,
      result: "No answer",
      nextStep: "Try again tomorrow",
    });
    const second = await repository.recordCallAttempt({
      taskId,
      startedAt: new Date(startedAt.getTime() + 60_000),
      endedAt: new Date(startedAt.getTime() + 120_000),
      result: "Customer answered",
    });

    expect(first.attempt_number).toBe(1);
    expect(second.attempt_number).toBe(2);
    expect(first.next_step).toBe("Try again tomorrow");
    expect(second.next_step).toBeNull();
  });

  test("enforces positive unique call attempt numbers and valid fields", async () => {
    const taskId = await createTask(await createContact());
    await insertAttemptDirect({ taskId, attemptNumber: 1 });

    await expect(insertAttemptDirect({ taskId, attemptNumber: 1 })).rejects.toMatchObject({
      code: "23505",
    });
    await expect(insertAttemptDirect({ taskId, attemptNumber: 0 })).rejects.toMatchObject({
      code: "23514",
    });
    await expect(
      insertAttemptDirect({ taskId, endedAt: new Date(startedAt.getTime() - 1) }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(insertAttemptDirect({ taskId, result: "   " })).rejects.toMatchObject({
      code: "23514",
    });
    await expect(insertAttemptDirect({ taskId, nextStep: "   " })).rejects.toMatchObject({
      code: "23514",
    });
  });

  test("rolls back an invalid attempt and does not consume its number", async () => {
    const taskId = await createTask(await createContact());

    await expect(
      repository.recordCallAttempt({ taskId, startedAt, result: "   " }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(countAttempts(taskId)).resolves.toBe(0);

    const valid = await repository.recordCallAttempt({
      taskId,
      startedAt,
      result: "No answer",
    });
    expect(valid.attempt_number).toBe(1);
    await expect(countAttempts(taskId)).resolves.toBe(1);
  });

  test("completes a task with a result and completion timestamp", async () => {
    const taskId = await createTask(await createContact());
    const completedAt = new Date("2026-10-31T12:30:00.000Z");

    const task = await repository.completeTask({
      taskId,
      result: "Customer confirmed delivery for tomorrow",
      completedAt,
    });

    expect(task).toMatchObject({
      id: taskId,
      status: "completed",
      result: "Customer confirmed delivery for tomorrow",
      completed_at: completedAt,
      next_step: null,
    });
  });

  test("rejects a blank completion result and leaves the task open", async () => {
    const taskId = await createTask(await createContact());

    await expect(
      repository.completeTask({ taskId, result: "   " }),
    ).rejects.toMatchObject({ code: "23514" });
    const stored = await pool.query<{ status: string; completed_at: Date | null }>(
      "SELECT status, completed_at FROM customer_tasks WHERE id = $1",
      [taskId],
    );
    expect(stored.rows).toEqual([{ status: "open", completed_at: null }]);
  });

  test("does not expose update or delete operations for call attempts", async () => {
    expect(Object.keys(repository).sort()).toEqual([
      "completeTask",
      "createTask",
      "recordCallAttempt",
    ]);
  });

  test("foreign keys block deleting referenced contact, conversation, and order", async () => {
    const contactId = await createContact();
    const taskId = await createTask(contactId);
    await expect(pool.query("DELETE FROM contacts WHERE id = $1", [contactId])).rejects.toMatchObject({
      code: "23503",
    });
    await pool.query("DELETE FROM customer_tasks WHERE id = $1", [taskId]);

    const conversationId = await createConversation(contactId);
    const conversationTaskId = await createTask(contactId, { conversationId });
    await expect(
      pool.query("DELETE FROM conversations WHERE id = $1", [conversationId]),
    ).rejects.toMatchObject({ code: "23503" });
    await pool.query("DELETE FROM customer_tasks WHERE id = $1", [conversationTaskId]);

    const orderConversationId = await createConversation(contactId);
    const orderId = await createOrder(orderConversationId);
    const orderTaskId = await createTask(contactId, {
      conversationId: orderConversationId,
      orderId,
    });
    await expect(pool.query("DELETE FROM orders WHERE id = $1", [orderId])).rejects.toMatchObject({
      code: "23503",
    });
    await pool.query("DELETE FROM customer_tasks WHERE id = $1", [orderTaskId]);
  });

  test("deleting a task cascades only to its call attempts", async () => {
    const contactId = await createContact();
    const taskId = await createTask(contactId);
    await repository.recordCallAttempt({ taskId, startedAt, result: "No answer" });

    await pool.query("DELETE FROM customer_tasks WHERE id = $1", [taskId]);

    await expect(countAttempts(taskId)).resolves.toBe(0);
    const contact = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM contacts WHERE id = $1",
      [contactId],
    );
    expect(contact.rows[0]?.count).toBe(1);
  });
});
