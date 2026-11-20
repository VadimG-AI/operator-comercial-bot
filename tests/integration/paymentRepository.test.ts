import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import {
  createPaymentRepository,
  type PaymentProvider,
  type RecordPaymentInput,
} from "../../src/db/paymentRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller_payment_task2";
const pool = createPool(databaseUrl);
const repository = createPaymentRepository(pool);
const receivedAt = new Date("2026-10-31T08:30:00.000Z");
const matchedAt = new Date("2026-10-31T09:00:00.000Z");

type DirectPaymentOverrides = {
  provider?: string | null;
  externalPaymentId?: string | null;
  sourceDocument?: string | null;
  externalDeliveryCode?: string | null;
  receivedAt?: Date | string | null;
  currency?: string | null;
  grossAmount?: number | string | null;
  commissionAmount?: number | string | null;
  idempotencyKey?: string | null;
  status?: string | null;
};

type DirectMatchOverrides = {
  orderId?: string | null;
  deliveryId?: string | null;
  status?: string | null;
  differenceAmount?: number | string | null;
  reasonCode?: string | null;
  matchMethod?: string | null;
  actorType?: string | null;
  actorId?: string | null;
  matchedAt?: Date | null;
};

function paymentInput(
  overrides: Partial<RecordPaymentInput> = {},
): RecordPaymentInput {
  return {
    provider: "qcn",
    externalPaymentId: `qcn-payment:${randomUUID()}`,
    sourceDocument: `statement:${randomUUID()}`,
    externalDeliveryCode: "AWB-PAYMENT-1",
    receivedAt,
    grossAmount: "50.05",
    commissionAmount: "1.25",
    idempotencyKey: `payment:${randomUUID()}`,
    ...overrides,
  };
}

async function createOrder(totalAmount = "50.05", status = "draft"): Promise<string> {
  const contact = await pool.query<{ id: string }>(
    "INSERT INTO contacts (display_name) VALUES ('Synthetic payment customer') RETURNING id",
  );
  const conversation = await pool.query<{ id: string }>(
    "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
    [contact.rows[0]!.id],
  );
  const order = await pool.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, status, channel, created_by_type,
        created_by_id, occurred_at, conversation_id)
     VALUES ('payment-test', $1, $2, 'payment-test', 'system', NULL, now(), $3)
     RETURNING id`,
    [`payment-order:${randomUUID()}`, status, conversation.rows[0]!.id],
  );
  const orderId = order.rows[0]!.id;

  await pool.query(
    `INSERT INTO order_lines (order_id, sku, product_name, quantity, unit_price)
     VALUES ($1, $2, 'Synthetic payment test item', 1, $3)`,
    [orderId, `PAY-${randomUUID()}`, totalAmount],
  );

  return orderId;
}

async function insertDelivery(
  orderId: string,
  courier: PaymentProvider = "qcn",
  externalCode: string | null = "AWB-PAYMENT-1",
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO deliveries
       (order_id, courier, external_code, status, handed_over_at, last_event_at)
     VALUES ($1, $2, $3, 'handed_to_courier', $4, $4)
     RETURNING id`,
    [orderId, courier, externalCode, receivedAt],
  );
  return result.rows[0]!.id;
}

async function insertPaymentDirect(
  overrides: DirectPaymentOverrides = {},
): Promise<string> {
  const value = <T>(actual: T | undefined, fallback: T): T =>
    actual === undefined ? fallback : actual;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO payments
       (provider, external_payment_id, source_document, external_delivery_code,
        received_at, currency, gross_amount, commission_amount, idempotency_key, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      value(overrides.provider, "qcn"),
      value(overrides.externalPaymentId, `direct:${randomUUID()}`),
      value(overrides.sourceDocument, `direct-document:${randomUUID()}`),
      value(overrides.externalDeliveryCode, "AWB-DIRECT-1"),
      value(overrides.receivedAt, receivedAt),
      value(overrides.currency, "MDL"),
      value(overrides.grossAmount, "50.05"),
      value(overrides.commissionAmount, "1.25"),
      value(overrides.idempotencyKey, `direct-key:${randomUUID()}`),
      value(overrides.status, "unmatched"),
    ],
  );
  return result.rows[0]!.id;
}

async function insertMatchDirect(
  paymentId: string,
  overrides: DirectMatchOverrides = {},
): Promise<string> {
  const value = <T>(actual: T | undefined, fallback: T): T =>
    actual === undefined ? fallback : actual;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO payment_matches
       (payment_id, order_id, delivery_id, status, difference_amount, reason_code,
        match_method, actor_type, actor_id, matched_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      paymentId,
      value(overrides.orderId, null),
      value(overrides.deliveryId, null),
      value(overrides.status, "exception"),
      value(overrides.differenceAmount, null),
      value(overrides.reasonCode, "manual_review"),
      value(overrides.matchMethod, "manual_review"),
      value(overrides.actorType, "system"),
      value(overrides.actorId, null),
      value(overrides.matchedAt, matchedAt),
    ],
  );
  return result.rows[0]!.id;
}

async function paymentStatus(paymentId: string): Promise<string> {
  const result = await pool.query<{ status: string }>(
    "SELECT status FROM payments WHERE id = $1",
    [paymentId],
  );
  return result.rows[0]!.status;
}

async function orderStatus(orderId: string): Promise<string> {
  const result = await pool.query<{ status: string }>(
    "SELECT status FROM orders WHERE id = $1",
    [orderId],
  );
  return result.rows[0]!.status;
}

async function deliveryStatus(deliveryId: string): Promise<string> {
  const result = await pool.query<{ status: string }>(
    "SELECT status FROM deliveries WHERE id = $1",
    [deliveryId],
  );
  return result.rows[0]!.status;
}

async function countMatches(paymentId: string): Promise<number> {
  const result = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM payment_matches WHERE payment_id = $1",
    [paymentId],
  );
  return result.rows[0]!.count;
}

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query(
    `TRUNCATE TABLE payment_matches, payments, delivery_events, deliveries,
     order_lines, orders, exceptions, messages, conversations, contacts CASCADE`,
  );
});

afterAll(async () => {
  await pool.end();
});

describe("payment repository", () => {
  test("exposes only recordPayment and matchPayment", () => {
    expect(Object.keys(repository).sort()).toEqual(["matchPayment", "recordPayment"]);
  });

  test("records gross and commission and returns the exact generated net", async () => {
    const input = paymentInput({ grossAmount: "50.05", commissionAmount: "1.25" });

    const payment = await repository.recordPayment(input);

    expect(payment).toMatchObject({
      provider: "qcn",
      external_payment_id: input.externalPaymentId,
      source_document: input.sourceDocument,
      external_delivery_code: "AWB-PAYMENT-1",
      received_at: receivedAt,
      currency: "MDL",
      gross_amount: "50.05",
      commission_amount: "1.25",
      net_amount: "48.80",
      idempotency_key: input.idempotencyKey,
      status: "unmatched",
    });
  });

  test("uses MDL and unmatched as database defaults", async () => {
    const result = await pool.query<{ currency: string; status: string }>(
      `INSERT INTO payments
         (provider, external_payment_id, source_document, received_at,
          gross_amount, commission_amount, idempotency_key)
       VALUES ('qcn', $1, $2, $3, 8.00, 0.00, $4)
       RETURNING currency, status`,
      [`default:${randomUUID()}`, `default-doc:${randomUUID()}`, receivedAt, `default:${randomUUID()}`],
    );

    expect(result.rows[0]).toEqual({ currency: "MDL", status: "unmatched" });
  });

  test.each([
    ["provider", { provider: "unknown" }, "23514"],
    ["external payment id", { externalPaymentId: " \t\n" }, "23514"],
    ["source document", { sourceDocument: "\t\n " }, "23514"],
    ["external delivery code", { externalDeliveryCode: " \n\t" }, "23514"],
    ["received date", { receivedAt: null }, "23502"],
    ["currency", { currency: "EUR" }, "23514"],
    ["gross amount", { grossAmount: "-0.01" }, "23514"],
    ["commission amount", { commissionAmount: "-0.01" }, "23514"],
    ["commission above gross", { grossAmount: "1.00", commissionAmount: "1.01" }, "23514"],
    ["idempotency key", { idempotencyKey: " \t\n" }, "23514"],
    ["payment status", { status: "paid" }, "23514"],
  ] as const)("rejects SQL payment constraint for %s", async (_name, overrides, code) => {
    await expect(
      insertPaymentDirect(overrides),
    ).rejects.toMatchObject({ code });
  });

  test("rejects an invalid received date in direct SQL", async () => {
    await expect(
      insertPaymentDirect({ receivedAt: "not-a-date" }),
    ).rejects.toMatchObject({ code: "22007" });
  });

  test.each([
    "qcn",
    "nova_post",
    "posta_moldovei",
    "fan_courier",
    "evs_curier",
  ] as const)("accepts payment provider %s", async (provider) => {
    const payment = await repository.recordPayment(paymentInput({ provider }));

    expect(payment.provider).toBe(provider);
  });

  test("returns the existing row for an identical idempotency key and payload", async () => {
    const input = paymentInput();
    const first = await repository.recordPayment(input);
    const duplicate = await repository.recordPayment({ ...input });

    expect(duplicate.id).toBe(first.id);
    expect(duplicate.net_amount).toBe("48.80");
    const count = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM payments WHERE idempotency_key = $1",
      [input.idempotencyKey],
    );
    expect(count.rows[0]?.count).toBe(1);
  });

  test("normalizes harmless JavaScript floating noise before an idempotent retry", async () => {
    const input = paymentInput({
      grossAmount: 0.1 + 0.2,
      commissionAmount: 0,
    });

    const first = await repository.recordPayment(input);
    const repeated = await repository.recordPayment({ ...input });

    expect(first).toMatchObject({ gross_amount: "0.30", net_amount: "0.30" });
    expect(repeated.id).toBe(first.id);
  });

  test.each(["50.055", 50.055])(
    "rejects payment amounts with real precision above two decimals: %s",
    async (grossAmount) => {
      await expect(
        repository.recordPayment(paymentInput({ grossAmount })),
      ).rejects.toThrow("payment_amount_precision_invalid");

      const count = await pool.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM payments",
      );
      expect(count.rows[0]?.count).toBe(0);
    },
  );

  test("serializes concurrent identical payment records into one row", async () => {
    const input = paymentInput();

    const [first, second] = await Promise.all([
      repository.recordPayment(input),
      repository.recordPayment({ ...input }),
    ]);

    expect(second.id).toBe(first.id);
    const count = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM payments WHERE idempotency_key = $1",
      [input.idempotencyKey],
    );
    expect(count.rows[0]?.count).toBe(1);
  });

  test("keeps one winner when concurrent payment payloads share a key", async () => {
    const input = paymentInput();

    const results = await Promise.allSettled([
      repository.recordPayment(input),
      repository.recordPayment({ ...input, grossAmount: "51.05" }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: "payment_idempotency_conflict" }),
    });
    const count = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM payments WHERE idempotency_key = $1",
      [input.idempotencyKey],
    );
    expect(count.rows[0]?.count).toBe(1);
  });

  test("rejects a changed payload under the same idempotency key without mutation", async () => {
    const input = paymentInput();
    const first = await repository.recordPayment(input);

    await expect(
      repository.recordPayment({ ...input, grossAmount: "51.05" }),
    ).rejects.toThrow("payment_idempotency_conflict");

    const stored = await pool.query<{ gross_amount: string; net_amount: string }>(
      "SELECT gross_amount::text, net_amount::text FROM payments WHERE id = $1",
      [first.id],
    );
    expect(stored.rows[0]).toEqual({ gross_amount: "50.05", net_amount: "48.80" });
  });

  test("rejects a semantic duplicate within provider and source document", async () => {
    const input = paymentInput();
    await repository.recordPayment(input);

    await expect(
      repository.recordPayment({ ...input, idempotencyKey: `different:${randomUUID()}` }),
    ).rejects.toMatchObject({ code: "23505" });
  });

  test("keeps a payment unmatched when no order is supplied", async () => {
    const payment = await repository.recordPayment(paymentInput());

    expect(payment.status).toBe("unmatched");
    expect(await countMatches(payment.id)).toBe(0);
  });

  test("matches the exact courier, delivery code and order total without changing their states", async () => {
    const orderId = await createOrder("50.05", "draft");
    const deliveryId = await insertDelivery(orderId, "qcn", "AWB-PAYMENT-1");
    const payment = await repository.recordPayment(paymentInput());

    const match = await repository.matchPayment({
      paymentId: payment.id,
      orderId,
      actorType: "system",
      matchedAt,
    });

    expect(match).toMatchObject({
      payment_id: payment.id,
      order_id: orderId,
      delivery_id: deliveryId,
      status: "matched",
      difference_amount: "0.00",
      reason_code: null,
      match_method: "external_code_and_amount",
      actor_type: "system",
      actor_id: null,
      matched_at: matchedAt,
    });
    expect(await paymentStatus(payment.id)).toBe("matched");
    expect(await orderStatus(orderId)).toBe("draft");
    expect(await deliveryStatus(deliveryId)).toBe("handed_to_courier");
  });

  test.each([
    {
      name: "courier mismatch",
      orderTotal: "50.05",
      deliveryCourier: "nova_post" as const,
      deliveryCode: "AWB-PAYMENT-1",
      paymentCourier: "qcn" as const,
      paymentCode: "AWB-PAYMENT-1",
      grossAmount: "50.05",
      reason: "courier_mismatch",
      difference: "0.00",
    },
    {
      name: "external code mismatch",
      orderTotal: "50.05",
      deliveryCourier: "qcn" as const,
      deliveryCode: "AWB-DELIVERY-2",
      paymentCourier: "qcn" as const,
      paymentCode: "AWB-PAYMENT-1",
      grossAmount: "50.05",
      reason: "external_code_mismatch",
      difference: "0.00",
    },
    {
      name: "amount mismatch",
      orderTotal: "49.99",
      deliveryCourier: "qcn" as const,
      deliveryCode: "AWB-PAYMENT-1",
      paymentCourier: "qcn" as const,
      paymentCode: "AWB-PAYMENT-1",
      grossAmount: "50.05",
      reason: "amount_mismatch",
      difference: "0.06",
    },
  ])("persists an exception for $name", async (scenario) => {
    const orderId = await createOrder(scenario.orderTotal);
    const deliveryId = await insertDelivery(
      orderId,
      scenario.deliveryCourier,
      scenario.deliveryCode,
    );
    const payment = await repository.recordPayment(
      paymentInput({
        provider: scenario.paymentCourier,
        externalDeliveryCode: scenario.paymentCode,
        grossAmount: scenario.grossAmount,
      }),
    );

    const match = await repository.matchPayment({
      paymentId: payment.id,
      orderId,
      actorType: "operator",
      actorId: "operator-17",
      matchedAt,
    });

    expect(match).toMatchObject({
      payment_id: payment.id,
      order_id: orderId,
      delivery_id: deliveryId,
      status: "exception",
      difference_amount: scenario.difference,
      reason_code: scenario.reason,
      match_method: "manual_review",
      actor_type: "operator",
      actor_id: "operator-17",
    });
    expect(await paymentStatus(payment.id)).toBe("exception");
  });

  test("records an exception when the order has no delivery", async () => {
    const orderId = await createOrder("40.00");
    const payment = await repository.recordPayment(paymentInput());

    const match = await repository.matchPayment({
      paymentId: payment.id,
      orderId,
      actorType: "system",
      matchedAt,
    });

    expect(match).toMatchObject({
      payment_id: payment.id,
      order_id: orderId,
      delivery_id: null,
      status: "exception",
      difference_amount: "10.05",
      reason_code: "delivery_missing",
      match_method: "manual_review",
    });
    expect(await paymentStatus(payment.id)).toBe("exception");
  });

  test("rolls back when the requested order does not exist", async () => {
    const payment = await repository.recordPayment(paymentInput());

    await expect(
      repository.matchPayment({
        paymentId: payment.id,
        orderId: randomUUID(),
        actorType: "system",
        matchedAt,
      }),
    ).rejects.toThrow("payment_order_not_found");

    expect(await paymentStatus(payment.id)).toBe("unmatched");
    expect(await countMatches(payment.id)).toBe(0);
  });

  test("returns the same match for a repeated request on the same order", async () => {
    const orderId = await createOrder();
    await insertDelivery(orderId);
    const payment = await repository.recordPayment(paymentInput());
    const input = { paymentId: payment.id, orderId, actorType: "system" as const, matchedAt };

    const first = await repository.matchPayment(input);
    const repeated = await repository.matchPayment(input);

    expect(repeated.id).toBe(first.id);
    expect(await countMatches(payment.id)).toBe(1);
  });

  test("rejects a second match request for a different order", async () => {
    const firstOrderId = await createOrder();
    await insertDelivery(firstOrderId);
    const secondOrderId = await createOrder();
    const payment = await repository.recordPayment(paymentInput());
    await repository.matchPayment({
      paymentId: payment.id,
      orderId: firstOrderId,
      actorType: "system",
      matchedAt,
    });

    await expect(
      repository.matchPayment({
        paymentId: payment.id,
        orderId: secondOrderId,
        actorType: "system",
        matchedAt,
      }),
    ).rejects.toThrow("payment_already_reconciled");
    expect(await countMatches(payment.id)).toBe(1);
  });

  test("rolls back an operator match with a whitespace actor id", async () => {
    const orderId = await createOrder();
    await insertDelivery(orderId);
    const payment = await repository.recordPayment(paymentInput());

    await expect(
      repository.matchPayment({
        paymentId: payment.id,
        orderId,
        actorType: "operator",
        actorId: " \t\n",
        matchedAt,
      }),
    ).rejects.toMatchObject({ code: "23514" });

    expect(await paymentStatus(payment.id)).toBe("unmatched");
    expect(await countMatches(payment.id)).toBe(0);
  });

  test("rejects deleting or moving a referenced payment, order, or delivery", async () => {
    const orderId = await createOrder();
    const deliveryId = await insertDelivery(orderId);
    const payment = await repository.recordPayment(paymentInput());
    await repository.matchPayment({
      paymentId: payment.id,
      orderId,
      actorType: "system",
      matchedAt,
    });

    await expect(pool.query("DELETE FROM payments WHERE id = $1", [payment.id])).rejects.toMatchObject({
      code: "23503",
    });
    await expect(
      pool.query("UPDATE payments SET id = $2 WHERE id = $1", [payment.id, randomUUID()]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query("DELETE FROM orders WHERE id = $1", [orderId])).rejects.toMatchObject({
      code: "23503",
    });
    await expect(
      pool.query("UPDATE orders SET id = $2 WHERE id = $1", [orderId, randomUUID()]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(pool.query("DELETE FROM deliveries WHERE id = $1", [deliveryId])).rejects.toMatchObject({
      code: "23503",
    });
    await expect(
      pool.query("UPDATE deliveries SET id = $2 WHERE id = $1", [deliveryId, randomUUID()]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  test("enforces payment match invariants and actor text in direct SQL", async () => {
    const paymentId = await insertPaymentDirect();
    const orderId = await createOrder();
    const deliveryId = await insertDelivery(orderId);
    const validException = {
      orderId,
      deliveryId,
      differenceAmount: "1.00",
      status: "exception",
      reasonCode: "amount_mismatch",
      matchMethod: "manual_review",
    } as const;

    for (const overrides of [
      { ...validException, status: "unknown" },
      { ...validException, reasonCode: " \t\n" },
      { ...validException, matchMethod: "automatic" },
      { ...validException, actorType: "robot" },
      { ...validException, actorType: "system", actorId: " \t\n" },
      { ...validException, actorType: "operator", actorId: null },
      { ...validException, actorType: "operator", actorId: "\t\n " },
      { ...validException, status: "exception", reasonCode: null },
      {
        orderId: null,
        deliveryId: null,
        status: "matched",
        differenceAmount: "0.00",
        reasonCode: null,
        matchMethod: "external_code_and_amount",
      },
      {
        ...validException,
        status: "matched",
        differenceAmount: "1.00",
        reasonCode: null,
        matchMethod: "external_code_and_amount",
      },
      {
        ...validException,
        status: "matched",
        differenceAmount: "0.00",
        reasonCode: "amount_mismatch",
        matchMethod: "external_code_and_amount",
      },
      {
        orderId,
        deliveryId: null,
        status: "exception",
        differenceAmount: null,
        reasonCode: "delivery_missing",
        matchMethod: "manual_review",
      },
    ]) {
      await expect(insertMatchDirect(paymentId, overrides)).rejects.toMatchObject({ code: "23514" });
    }
  });

  test("keeps payment matches append-only", async () => {
    const paymentId = await insertPaymentDirect();
    const orderId = await createOrder();
    const deliveryId = await insertDelivery(orderId);
    const matchId = await insertMatchDirect(paymentId, {
      orderId,
      deliveryId,
      differenceAmount: "1.00",
      reasonCode: "amount_mismatch",
    });

    await expect(
      pool.query("UPDATE payment_matches SET reason_code = 'rewritten' WHERE id = $1", [matchId]),
    ).rejects.toThrow(/immutable/i);
    await expect(pool.query("DELETE FROM payment_matches WHERE id = $1", [matchId])).rejects.toThrow(
      /immutable/i,
    );
  });

  test("serializes concurrent requests into one match for the same order", async () => {
    const orderId = await createOrder();
    await insertDelivery(orderId);
    const payment = await repository.recordPayment(paymentInput());
    const input = { paymentId: payment.id, orderId, actorType: "system" as const, matchedAt };

    const results = await Promise.all([
      repository.matchPayment(input),
      repository.matchPayment(input),
    ]);

    expect(results[0]?.id).toBe(results[1]?.id);
    expect(await countMatches(payment.id)).toBe(1);
  });

  test("upgrades a valid 018 unresolved exception without deleting it", async () => {
    const schema = `payment_upgrade_${randomUUID().replaceAll("-", "")}`;
    const isolatedUrl = new URL(databaseUrl);
    isolatedUrl.searchParams.set("options", `-csearch_path=${schema},public`);
    const isolatedPool = createPool(isolatedUrl.toString());

    await pool.query(`CREATE SCHEMA "${schema}"`);
    try {
      await isolatedPool.query(`
        CREATE TABLE orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
        CREATE TABLE deliveries (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
      `);
      const migration018 = await readFile(
        resolve(process.cwd(), "db", "migrations", "018_payments.sql"),
        "utf8",
      );
      await isolatedPool.query(migration018);
      const payment = await isolatedPool.query<{ id: string }>(
        `INSERT INTO payments
           (provider, external_payment_id, source_document, received_at,
            gross_amount, commission_amount, idempotency_key)
         VALUES ('qcn', 'legacy-payment', 'legacy-document', now(), 100, 0, 'legacy-key')
         RETURNING id`,
      );
      const legacyMatch = await isolatedPool.query<{ id: string }>(
        `INSERT INTO payment_matches
           (payment_id, status, reason_code, match_method, actor_type, matched_at)
         VALUES ($1, 'exception', 'manual_review', 'manual_review', 'system', now())
         RETURNING id`,
        [payment.rows[0]!.id],
      );

      const migration019 = await readFile(
        resolve(process.cwd(), "db", "migrations", "019_payment_match_integrity.sql"),
        "utf8",
      );
      await isolatedPool.query(migration019);

      const preserved = await isolatedPool.query<{
        reason_code: string;
        order_id: string | null;
      }>(
        "SELECT reason_code, order_id FROM payment_matches WHERE id = $1",
        [legacyMatch.rows[0]!.id],
      );
      expect(preserved.rows).toEqual([
        { reason_code: "legacy_unresolved", order_id: null },
      ]);
    } finally {
      await isolatedPool.end();
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
  });
});
