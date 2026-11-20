import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import {
  createDeliveryRepository,
  type CreateDeliveryInput,
} from "../../src/db/deliveryRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const repository = createDeliveryRepository(pool);
const handedOverAt = new Date("2026-10-31T08:00:00.000Z");

type DirectDeliveryOverrides = {
  courier?: string;
  externalCode?: string | null;
  status?: string;
  handedOverAt?: Date | null;
  contactResult?: string | null;
  nextAttemptAt?: Date | null;
  courierComment?: string | null;
  lastEventAt?: Date | null;
};

type DirectEventOverrides = {
  eventType?: string;
  occurredAt?: Date | null;
  attemptNumber?: number | null;
  contactResult?: string | null;
  nextAttemptAt?: Date | null;
  comment?: string | null;
  sourceType?: string;
  sourceId?: string | null;
  externalEventKey?: string | null;
};

async function createContact(): Promise<string> {
  const result = await pool.query<{ id: string }>(
    "INSERT INTO contacts (display_name) VALUES ('Synthetic delivery customer') RETURNING id",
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

async function createOrder(status = "draft"): Promise<string> {
  const contactId = await createContact();
  const conversationId = await createConversation(contactId);
  const result = await pool.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, status, channel, created_by_type,
        created_by_id, occurred_at, conversation_id)
     VALUES ('delivery-test', $1, $2, 'delivery-test', 'system', NULL, now(), $3)
     RETURNING id`,
    [`delivery-order:${randomUUID()}`, status, conversationId],
  );
  return result.rows[0]!.id;
}

function deliveryInput(
  orderId: string,
  courier: CreateDeliveryInput["courier"],
  overrides: Partial<CreateDeliveryInput> = {},
): CreateDeliveryInput {
  return {
    orderId,
    courier,
    handedOverAt,
    sourceType: "operator",
    sourceId: "operator-test",
    externalEventKey: `handover:${randomUUID()}`,
    ...overrides,
  };
}

async function insertDeliveryDirect(
  orderId: string,
  overrides: DirectDeliveryOverrides = {},
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO deliveries
       (order_id, courier, external_code, status, handed_over_at,
        contact_result, next_attempt_at, courier_comment, last_event_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      orderId,
      overrides.courier ?? "qcn",
      overrides.externalCode ?? null,
      overrides.status ?? "handed_to_courier",
      overrides.handedOverAt === undefined ? handedOverAt : overrides.handedOverAt,
      overrides.contactResult ?? null,
      overrides.nextAttemptAt ?? null,
      overrides.courierComment ?? null,
      overrides.lastEventAt === undefined ? handedOverAt : overrides.lastEventAt,
    ],
  );
  return result.rows[0]!.id;
}

async function insertEventDirect(
  deliveryId: string,
  overrides: DirectEventOverrides = {},
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO delivery_events
       (delivery_id, event_type, occurred_at, attempt_number, contact_result,
        next_attempt_at, comment, source_type, source_id, external_event_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      deliveryId,
      overrides.eventType ?? "external_update",
      overrides.occurredAt === undefined
        ? new Date(handedOverAt.getTime() + 60_000)
        : overrides.occurredAt,
      overrides.attemptNumber ?? null,
      overrides.contactResult ?? null,
      overrides.nextAttemptAt ?? null,
      overrides.comment ?? null,
      overrides.sourceType ?? "system",
      overrides.sourceId ?? null,
      overrides.externalEventKey ?? null,
    ],
  );
  return result.rows[0]!.id;
}

async function countEvents(deliveryId: string): Promise<number> {
  const result = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM delivery_events WHERE delivery_id = $1",
    [deliveryId],
  );
  return result.rows[0]!.count;
}

async function readDelivery(deliveryId: string): Promise<{
  status: string;
  courier: string;
  contact_result: string | null;
  next_attempt_at: Date | null;
  courier_comment: string | null;
  last_event_at: Date;
}> {
  const result = await pool.query<{
    status: string;
    courier: string;
    contact_result: string | null;
    next_attempt_at: Date | null;
    courier_comment: string | null;
    last_event_at: Date;
  }>(
    `SELECT status, courier, contact_result, next_attempt_at,
            courier_comment, last_event_at
       FROM deliveries WHERE id = $1`,
    [deliveryId],
  );
  return result.rows[0]!;
}

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query(
    `TRUNCATE TABLE delivery_events, deliveries, order_lines, orders,
     exceptions, messages, conversations, contacts CASCADE`,
  );
});

afterAll(async () => {
  await pool.end();
});

describe("delivery repository", () => {
  test("exposes only createDelivery and recordEvent", () => {
    expect(Object.keys(repository).sort()).toEqual(["createDelivery", "recordEvent"]);
  });

  test.each([
    { courier: "qcn", sourceType: "operator", sourceId: "operator-test" },
    { courier: "nova_post", sourceType: "operator", sourceId: "operator-test" },
    { courier: "posta_moldovei", sourceType: "operator", sourceId: "operator-test" },
    { courier: "fan_courier", sourceType: "legacy", sourceId: null },
    { courier: "evs_curier", sourceType: "legacy", sourceId: null },
  ] as const)("creates a delivery for courier $courier", async ({ courier, sourceType, sourceId }) => {
    const orderId = await createOrder();

    const delivery = await repository.createDelivery(
      deliveryInput(orderId, courier, { sourceType, sourceId }),
    );

    expect(delivery).toMatchObject({
      order_id: orderId,
      courier,
      status: "handed_to_courier",
      handed_over_at: handedOverAt,
      last_event_at: handedOverAt,
    });
    expect(await countEvents(delivery.id)).toBe(1);
  });

  test.each([
    ["fan_courier", "operator"],
    ["fan_courier", "system"],
    ["fan_courier", "import"],
    ["evs_curier", "operator"],
    ["evs_curier", "system"],
    ["evs_curier", "import"],
  ] as const)("rejects legacy courier %s with source type %s before insert", async (courier, sourceType) => {
    const orderId = await createOrder();
    let errorMessage: string | undefined;

    try {
      await repository.createDelivery(
        deliveryInput(orderId, courier, {
          sourceType,
          sourceId: sourceType === "operator" ? "operator-test" : null,
        }),
      );
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    const deliveryCount = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM deliveries WHERE order_id = $1",
      [orderId],
    );
    const eventCount = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM delivery_events e
         JOIN deliveries d ON d.id = e.delivery_id
        WHERE d.order_id = $1`,
      [orderId],
    );

    expect.soft(errorMessage).toBe("delivery_legacy_courier_requires_legacy_source_type");
    expect.soft(deliveryCount.rows[0]?.count).toBe(0);
    expect(eventCount.rows[0]?.count).toBe(0);
  });

  test("enforces one delivery per order", async () => {
    const orderId = await createOrder();
    await repository.createDelivery(deliveryInput(orderId, "qcn"));

    await expect(
      repository.createDelivery(deliveryInput(orderId, "nova_post")),
    ).rejects.toMatchObject({ code: "23505" });
  });

  test("rejects an order that does not exist", async () => {
    await expect(
      repository.createDelivery(deliveryInput(randomUUID(), "qcn")),
    ).rejects.toThrow(/order.*not_found/i);

    const result = await pool.query("SELECT count(*)::int AS count FROM deliveries");
    expect(result.rows[0]?.count).toBe(0);
  });

  test("prevents deleting or moving an order after delivery creation", async () => {
    const orderId = await createOrder();
    await repository.createDelivery(deliveryInput(orderId, "qcn"));

    await expect(pool.query("DELETE FROM orders WHERE id = $1", [orderId])).rejects.toMatchObject({
      code: "23503",
    });
    await expect(
      pool.query("UPDATE orders SET id = $2 WHERE id = $1", [orderId, randomUUID()]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  test("makes external codes unique per courier and permits reuse across couriers", async () => {
    const firstOrderId = await createOrder();
    const first = await repository.createDelivery(
      deliveryInput(firstOrderId, "qcn", { externalCode: "AWB-77" }),
    );

    await expect(
      repository.createDelivery(
        deliveryInput(await createOrder(), "qcn", { externalCode: "AWB-77" }),
      ),
    ).rejects.toMatchObject({ code: "23505" });

    const otherCourier = await repository.createDelivery(
      deliveryInput(await createOrder(), "nova_post", { externalCode: "AWB-77" }),
    );
    expect(otherCourier.id).not.toBe(first.id);
  });

  test("rejects external codes made only of whitespace in repository and SQL", async () => {
    await expect(
      repository.createDelivery(
        deliveryInput(await createOrder(), "qcn", { externalCode: "\t\n" }),
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      insertDeliveryDirect(await createOrder(), { externalCode: " \t\n" }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("creates exactly one handed_over event with matching time and source", async () => {
    const orderId = await createOrder();
    const sourceId = "operator-23";
    const externalEventKey = `handover:${randomUUID()}`;

    const delivery = await repository.createDelivery(
      deliveryInput(orderId, "qcn", { sourceId, externalEventKey }),
    );
    const events = await pool.query<{
      event_type: string;
      occurred_at: Date;
      attempt_number: number | null;
      source_type: string;
      source_id: string | null;
      external_event_key: string | null;
    }>(
      `SELECT event_type, occurred_at, attempt_number, source_type,
              source_id, external_event_key
         FROM delivery_events WHERE delivery_id = $1`,
      [delivery.id],
    );

    expect(events.rows).toEqual([
      {
        event_type: "handed_over",
        occurred_at: handedOverAt,
        attempt_number: null,
        source_type: "operator",
        source_id: sourceId,
        external_event_key: externalEventKey,
      },
    ]);
  });

  test("rolls back a delivery if its handed_over event insert fails", async () => {
    const externalEventKey = `duplicate-handover:${randomUUID()}`;
    await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn", { externalEventKey }),
    );
    const secondOrderId = await createOrder();

    await expect(
      repository.createDelivery(
        deliveryInput(secondOrderId, "qcn", { externalEventKey }),
      ),
    ).rejects.toMatchObject({ code: "23505" });

    const deliveryCount = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM deliveries WHERE order_id = $1",
      [secondOrderId],
    );
    const eventCount = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM delivery_events e
         JOIN deliveries d ON d.id = e.delivery_id
        WHERE d.order_id = $1`,
      [secondOrderId],
    );
    expect(deliveryCount.rows[0]?.count).toBe(0);
    expect(eventCount.rows[0]?.count).toBe(0);
  });

  test("accepts all allowed event source types", async () => {
    for (const sourceType of ["operator", "system", "import", "legacy"] as const) {
      const delivery = await repository.createDelivery(
        deliveryInput(await createOrder(), "qcn", {
          sourceType,
          sourceId: sourceType === "operator" ? "operator-1" : null,
          externalEventKey: null,
        }),
      );
      expect(await countEvents(delivery.id)).toBe(1);
    }
  });

  test("records QCN attempts with consecutive numbers and delivery follow-up", async () => {
    const delivery = await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn"),
    );
    const firstAt = new Date(handedOverAt.getTime() + 60_000);
    const nextAttemptAt = new Date(firstAt.getTime() + 86_400_000);
    const secondAt = new Date(firstAt.getTime() + 120_000);

    const first = await repository.recordEvent({
      deliveryId: delivery.id,
      eventType: "delivery_attempt",
      occurredAt: firstAt,
      contactResult: "no_answer",
      nextAttemptAt,
      comment: "No response at the door",
      sourceType: "operator",
      sourceId: "operator-23",
    });
    const second = await repository.recordEvent({
      deliveryId: delivery.id,
      eventType: "delivery_attempt",
      occurredAt: secondAt,
      contactResult: "postponed",
      sourceType: "system",
    });

    expect(first.attempt_number).toBe(1);
    expect(first.contact_result).toBe("no_answer");
    expect(first.next_attempt_at).toEqual(nextAttemptAt);
    expect(second.attempt_number).toBe(2);
    expect(second.contact_result).toBe("postponed");
    const stored = await readDelivery(delivery.id);
    expect(stored).toMatchObject({
      status: "handed_to_courier",
      courier: "qcn",
      contact_result: "postponed",
      next_attempt_at: null,
      courier_comment: null,
      last_event_at: secondAt,
    });
  });

  test("serializes concurrent QCN attempts with unique consecutive numbers", async () => {
    const delivery = await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn"),
    );
    const occurredAt = new Date(handedOverAt.getTime() + 60_000);

    const events = await Promise.all([
      repository.recordEvent({
        deliveryId: delivery.id,
        eventType: "delivery_attempt",
        occurredAt,
        contactResult: "no_answer",
        sourceType: "system",
      }),
      repository.recordEvent({
        deliveryId: delivery.id,
        eventType: "delivery_attempt",
        occurredAt,
        contactResult: "answered",
        sourceType: "system",
      }),
    ]);

    expect(events.map((event) => event.attempt_number).sort()).toEqual([1, 2]);
    const stored = await pool.query<{ attempt_number: number }>(
      `SELECT attempt_number FROM delivery_events
        WHERE delivery_id = $1 AND event_type = 'delivery_attempt'
        ORDER BY attempt_number`,
      [delivery.id],
    );
    expect(stored.rows.map((event) => event.attempt_number)).toEqual([1, 2]);
  });

  test("rolls back a QCN attempt missing its required contact result", async () => {
    const delivery = await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn"),
    );
    const occurredAt = new Date(handedOverAt.getTime() + 60_000);

    await expect(
      repository.recordEvent({
        deliveryId: delivery.id,
        eventType: "delivery_attempt",
        occurredAt,
        sourceType: "system",
      }),
    ).rejects.toMatchObject({ code: "23514" });

    expect(await countEvents(delivery.id)).toBe(1);
    expect((await readDelivery(delivery.id)).last_event_at).toEqual(handedOverAt);
  });

  test("rejects and rolls back a next attempt earlier than its event", async () => {
    const delivery = await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn"),
    );
    const occurredAt = new Date(handedOverAt.getTime() + 60_000);

    await expect(
      repository.recordEvent({
        deliveryId: delivery.id,
        eventType: "delivery_attempt",
        occurredAt,
        contactResult: "no_answer",
        nextAttemptAt: new Date(occurredAt.getTime() - 1),
        sourceType: "system",
      }),
    ).rejects.toMatchObject({ code: "23514" });

    expect(await countEvents(delivery.id)).toBe(1);
    expect((await readDelivery(delivery.id)).last_event_at).toEqual(handedOverAt);
  });

  test("rejects delivery attempts for non-QCN couriers and rolls back", async () => {
    const delivery = await repository.createDelivery(
      deliveryInput(await createOrder(), "nova_post"),
    );

    await expect(
      repository.recordEvent({
        deliveryId: delivery.id,
        eventType: "delivery_attempt",
        occurredAt: new Date(handedOverAt.getTime() + 60_000),
        contactResult: "no_answer",
        sourceType: "operator",
        sourceId: "operator-23",
      }),
    ).rejects.toThrow(/qcn/i);

    expect(await countEvents(delivery.id)).toBe(1);
    expect(await readDelivery(delivery.id)).toMatchObject({
      status: "handed_to_courier",
      contact_result: null,
      next_attempt_at: null,
      courier_comment: null,
    });
  });

  test.each([
    ["delivered", "delivered"],
    ["physically_returned", "physically_returned"],
  ] as const)("moves QCN delivery to %s and clears follow-up", async (eventType, status) => {
    const delivery = await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn"),
    );
    const attemptAt = new Date(handedOverAt.getTime() + 60_000);
    await repository.recordEvent({
      deliveryId: delivery.id,
      eventType: "delivery_attempt",
      occurredAt: attemptAt,
      contactResult: "no_answer",
      nextAttemptAt: new Date(attemptAt.getTime() + 86_400_000),
      comment: "Follow up required",
      sourceType: "operator",
      sourceId: "operator-23",
    });

    const terminal = await repository.recordEvent({
      deliveryId: delivery.id,
      eventType,
      occurredAt: new Date(attemptAt.getTime() + 60_000),
      sourceType: "system",
    });

    expect(terminal.event_type).toBe(eventType);
    expect(await readDelivery(delivery.id)).toMatchObject({
      status,
      contact_result: null,
      next_attempt_at: null,
      courier_comment: null,
    });
  });

  test.each(["delivered", "physically_returned"] as const)(
    "rejects further events after terminal state %s",
    async (eventType) => {
      const delivery = await repository.createDelivery(
        deliveryInput(await createOrder(), "qcn"),
      );
      await repository.recordEvent({
        deliveryId: delivery.id,
        eventType,
        occurredAt: new Date(handedOverAt.getTime() + 60_000),
        sourceType: "system",
      });
      const count = await countEvents(delivery.id);

      await expect(
        repository.recordEvent({
          deliveryId: delivery.id,
          eventType: "external_update",
          occurredAt: new Date(handedOverAt.getTime() + 120_000),
          sourceType: "system",
        }),
      ).rejects.toThrow(/terminal|state/i);

      expect(await countEvents(delivery.id)).toBe(count);
    },
  );

  test("rejects an event older than the last delivery event", async () => {
    const delivery = await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn"),
    );
    const laterAt = new Date(handedOverAt.getTime() + 120_000);
    await repository.recordEvent({
      deliveryId: delivery.id,
      eventType: "external_update",
      occurredAt: laterAt,
      sourceType: "system",
    });

    await expect(
      repository.recordEvent({
        deliveryId: delivery.id,
        eventType: "external_update",
        occurredAt: new Date(handedOverAt.getTime() + 60_000),
        sourceType: "system",
      }),
    ).rejects.toThrow(/occurred.*last_event_at|before.*last_event/i);

    expect(await countEvents(delivery.id)).toBe(2);
    expect((await readDelivery(delivery.id)).last_event_at).toEqual(laterAt);
  });

  test("keeps external event keys idempotent for the same delivery", async () => {
    const externalEventKey = `global-event:${randomUUID()}`;
    const delivery = await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn", { externalEventKey }),
    );

    const duplicate = await repository.recordEvent({
      deliveryId: delivery.id,
      eventType: "external_update",
      occurredAt: new Date(handedOverAt.getTime() + 60_000),
      sourceType: "import",
      externalEventKey,
    });

    expect(duplicate).toMatchObject({
      delivery_id: delivery.id,
      event_type: "handed_over",
      external_event_key: externalEventKey,
    });
    expect(await countEvents(delivery.id)).toBe(1);
    expect((await readDelivery(delivery.id)).last_event_at).toEqual(handedOverAt);
  });

  test("enforces external event key uniqueness across deliveries", async () => {
    const externalEventKey = `global-event:${randomUUID()}`;
    await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn", { externalEventKey }),
    );
    const other = await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn"),
    );

    await expect(
      repository.recordEvent({
        deliveryId: other.id,
        eventType: "external_update",
        occurredAt: new Date(handedOverAt.getTime() + 60_000),
        sourceType: "import",
        externalEventKey,
      }),
    ).rejects.toMatchObject({ code: "23505" });

    expect(await countEvents(other.id)).toBe(1);
  });

  test("keeps order status unchanged after handover and delivery", async () => {
    const orderId = await createOrder("draft");
    const delivery = await repository.createDelivery(deliveryInput(orderId, "qcn"));
    const afterHandover = await pool.query<{ status: string }>(
      "SELECT status FROM orders WHERE id = $1",
      [orderId],
    );
    expect(afterHandover.rows[0]?.status).toBe("draft");

    await repository.recordEvent({
      deliveryId: delivery.id,
      eventType: "delivered",
      occurredAt: new Date(handedOverAt.getTime() + 60_000),
      sourceType: "system",
    });
    const afterDelivered = await pool.query<{ status: string }>(
      "SELECT status FROM orders WHERE id = $1",
      [orderId],
    );
    expect(afterDelivered.rows[0]?.status).toBe("draft");
  });

  test("rejects direct SQL violations of delivery constraints", async () => {
    const orderId = await createOrder();
    for (const input of [
      { courier: "unknown_courier" },
      { status: "in_transit" },
      { courier: "nova_post", contactResult: "answered" },
      { courierComment: " \t\n" },
      { handedOverAt: null },
    ]) {
      const expectedCode = input.handedOverAt === null ? "23502" : "23514";
      await expect(insertDeliveryDirect(orderId, input)).rejects.toMatchObject({
        code: expectedCode,
      });
    }
  });

  test("rejects direct SQL violations of delivery event constraints", async () => {
    const deliveryId = await insertDeliveryDirect(await createOrder());
    const laterAt = new Date(handedOverAt.getTime() + 60_000);
    const invalidRows: Array<[DirectEventOverrides, string]> = [
      [{ eventType: "unknown_event" }, "23514"],
      [{ eventType: "delivery_attempt", attemptNumber: 0, contactResult: "no_answer" }, "23514"],
      [{ eventType: "delivery_attempt", attemptNumber: 1 }, "23514"],
      [{ eventType: "external_update", contactResult: "answered" }, "23514"],
      [{ eventType: "external_update", nextAttemptAt: laterAt }, "23514"],
      [{ eventType: "delivery_attempt", attemptNumber: 1, contactResult: "no_answer", nextAttemptAt: new Date(laterAt.getTime() - 1) }, "23514"],
      [{ comment: " \t\n" }, "23514"],
      [{ sourceType: "provider" }, "23514"],
      [{ sourceType: "operator", sourceId: null }, "23514"],
      [{ sourceType: "operator", sourceId: "\t\n" }, "23514"],
      [{ sourceType: "system", sourceId: " \t\n" }, "23514"],
      [{ externalEventKey: " \t\n" }, "23514"],
    ];

    for (const [input, code] of invalidRows) {
      await expect(insertEventDirect(deliveryId, input)).rejects.toMatchObject({ code });
    }
  });

  test("enforces positive unique attempt numbers in direct SQL", async () => {
    const deliveryId = await insertDeliveryDirect(await createOrder());
    const first = await insertEventDirect(deliveryId, {
      eventType: "delivery_attempt",
      attemptNumber: 1,
      contactResult: "no_answer",
    });

    await expect(
      insertEventDirect(deliveryId, {
        eventType: "delivery_attempt",
        attemptNumber: 1,
        contactResult: "answered",
      }),
    ).rejects.toMatchObject({ code: "23505" });
    expect(first).toBeTruthy();
  });

  test("rejects UPDATE and DELETE of delivery events", async () => {
    const delivery = await repository.createDelivery(
      deliveryInput(await createOrder(), "qcn"),
    );
    const eventId = (
      await pool.query<{ id: string }>(
        "SELECT id FROM delivery_events WHERE delivery_id = $1",
        [delivery.id],
      )
    ).rows[0]!.id;

    await expect(
      pool.query("UPDATE delivery_events SET comment = 'rewritten' WHERE id = $1", [eventId]),
    ).rejects.toThrow(/immutable/i);
    await expect(pool.query("DELETE FROM delivery_events WHERE id = $1", [eventId])).rejects.toThrow(
      /immutable/i,
    );
    expect(await countEvents(delivery.id)).toBe(1);
  });
});
