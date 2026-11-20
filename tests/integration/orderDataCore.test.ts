import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const pool = createPool(
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller",
);

async function createOrder(options: {
  totalAmount?: string;
  source?: string;
  sourceOrderId?: string | null;
} = {}): Promise<string> {
  const source = options.source ?? `order-data-core:${randomUUID()}`;
  const sourceOrderId =
    options.sourceOrderId === undefined ? randomUUID() : options.sourceOrderId;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, status, total_amount, channel,
        created_by_type, created_by_id, occurred_at)
     VALUES ($1, $2, 'draft', $3, 'order-data-core-test', 'system', NULL, now())
     RETURNING id`,
    [source, sourceOrderId, options.totalAmount ?? "0"],
  );
  return result.rows[0]!.id;
}

async function insertLine(
  orderId: string,
  quantity: number,
  unitPrice: string,
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO order_lines
       (order_id, sku, product_name, quantity, unit_price)
     VALUES ($1, $2, 'Order data core test item', $3, $4)
     RETURNING id`,
    [orderId, `ODC-${randomUUID()}`, quantity, unitPrice],
  );
  return result.rows[0]!.id;
}

async function totalFor(orderId: string): Promise<string> {
  const result = await pool.query<{ total_amount: string }>(
    "SELECT total_amount::text FROM orders WHERE id = $1",
    [orderId],
  );
  return result.rows[0]!.total_amount;
}

beforeAll(async () => {
  await runMigrations(pool);
});

afterAll(async () => {
  await pool.end();
});

describe("order totals and idempotency", () => {
  test("new order without lines starts at zero despite a supplied total", async () => {
    const orderId = await createOrder({ totalAmount: "999.99" });

    await expect(totalFor(orderId)).resolves.toBe("0.00");
  });

  test("sums exact quantity times unit price for one and multiple lines", async () => {
    const orderId = await createOrder({ totalAmount: "800.00" });

    await insertLine(orderId, 2, "12.34");
    await expect(totalFor(orderId)).resolves.toBe("24.68");

    await insertLine(orderId, 3, "0.11");
    await expect(totalFor(orderId)).resolves.toBe("25.01");
  });

  test("recalculates after quantity and unit price updates", async () => {
    const orderId = await createOrder();
    const lineId = await insertLine(orderId, 1, "10.25");

    await pool.query("UPDATE order_lines SET quantity = 4 WHERE id = $1", [lineId]);
    await expect(totalFor(orderId)).resolves.toBe("41.00");

    await pool.query("UPDATE order_lines SET unit_price = 1.23 WHERE id = $1", [lineId]);
    await expect(totalFor(orderId)).resolves.toBe("4.92");
  });

  test("recalculates both orders when a line moves", async () => {
    const sourceOrderId = await createOrder();
    const destinationOrderId = await createOrder();
    const movedLineId = await insertLine(sourceOrderId, 2, "4.50");
    await insertLine(destinationOrderId, 1, "2.00");

    await pool.query("UPDATE order_lines SET order_id = $2 WHERE id = $1", [
      movedLineId,
      destinationOrderId,
    ]);

    await expect(totalFor(sourceOrderId)).resolves.toBe("0.00");
    await expect(totalFor(destinationOrderId)).resolves.toBe("11.00");
  });

  test("deleting the last line resets the order total to zero", async () => {
    const orderId = await createOrder();
    const lineId = await insertLine(orderId, 2, "5.50");

    await pool.query("DELETE FROM order_lines WHERE id = $1", [lineId]);

    await expect(totalFor(orderId)).resolves.toBe("0.00");
  });

  test("manual total updates cannot create drift from line sums", async () => {
    const orderId = await createOrder({ totalAmount: "999.99" });
    await insertLine(orderId, 2, "12.34");
    await insertLine(orderId, 3, "0.11");

    await pool.query("UPDATE orders SET total_amount = 5000 WHERE id = $1", [orderId]);

    await expect(totalFor(orderId)).resolves.toBe("25.01");
  });

  test("derives a non-null globally unique key from source and order identity", async () => {
    const sharedSourceOrderId = `external-${randomUUID()}`;
    const shopifyOrderId = await createOrder({
      source: "shopify",
      sourceOrderId: sharedSourceOrderId,
    });
    const onlineOrderId = await createOrder({
      source: "online",
      sourceOrderId: sharedSourceOrderId,
    });
    const keylessOrderOneId = await createOrder({
      source: "phone",
      sourceOrderId: null,
    });
    const keylessOrderTwoId = await createOrder({
      source: "phone",
      sourceOrderId: null,
    });

    const result = await pool.query<{
      id: string;
      source: string;
      source_order_id: string | null;
      idempotency_key: string;
    }>(
      `SELECT id, source, source_order_id, idempotency_key
       FROM orders
       WHERE id = ANY($1::uuid[])
       ORDER BY id`,
      [[shopifyOrderId, onlineOrderId, keylessOrderOneId, keylessOrderTwoId]],
    );
    const keysById = new Map(result.rows.map((row) => [row.id, row.idempotency_key]));
    const shopifyKey = keysById.get(shopifyOrderId);
    const onlineKey = keysById.get(onlineOrderId);
    const keylessOrderOneKey = keysById.get(keylessOrderOneId);
    const keylessOrderTwoKey = keysById.get(keylessOrderTwoId);

    expect(result.rows).toHaveLength(4);
    expect(result.rows.every((row) => row.idempotency_key.length > 0)).toBe(true);
    expect(shopifyKey).toBeTruthy();
    expect(onlineKey).toBeTruthy();
    expect(keylessOrderOneKey).toBeTruthy();
    expect(keylessOrderTwoKey).toBeTruthy();
    expect(shopifyKey).not.toBe(onlineKey);
    expect(keylessOrderOneKey).not.toBe(keylessOrderTwoKey);

    await pool.query("UPDATE orders SET status = 'paid' WHERE id = $1", [shopifyOrderId]);
    const stable = await pool.query<{ idempotency_key: string }>(
      "SELECT idempotency_key FROM orders WHERE id = $1",
      [shopifyOrderId],
    );
    expect(stable.rows[0]?.idempotency_key).toBe(shopifyKey);

    const schema = await pool.query<{ is_nullable: string; is_generated: string }>(
      `SELECT is_nullable, is_generated
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'orders'
         AND column_name = 'idempotency_key'`,
    );
    expect(schema.rows).toEqual([{ is_nullable: "NO", is_generated: "ALWAYS" }]);

    const uniqueConstraint = await pool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM information_schema.table_constraints
         WHERE table_schema = 'public'
           AND table_name = 'orders'
           AND constraint_name = 'orders_idempotency_key_key'
           AND constraint_type = 'UNIQUE'
       ) AS exists`,
    );
    expect(uniqueConstraint.rows[0]?.exists).toBe(true);
  });

  test("repeated import on source and source_order_id keeps one order and one key", async () => {
    const source = `shopify-test-${randomUUID()}`;
    const sourceOrderId = `external-${randomUUID()}`;
    const insertSql = `INSERT INTO orders
         (source, source_order_id, status, channel, created_by_type,
          created_by_id, occurred_at)
       VALUES ($1, $2, 'draft', 'order-data-core-test', 'system', NULL, now())
       ON CONFLICT (source, source_order_id) DO NOTHING
       RETURNING id, idempotency_key`;

    const first = await pool.query<{ id: string; idempotency_key: string }>(insertSql, [
      source,
      sourceOrderId,
    ]);
    const duplicate = await pool.query<{ id: string; idempotency_key: string }>(insertSql, [
      source,
      sourceOrderId,
    ]);

    expect(first.rows).toHaveLength(1);
    expect(duplicate.rows).toHaveLength(0);
    const stored = await pool.query<{ count: number; idempotency_key: string }>(
      `SELECT count(*)::int AS count, min(idempotency_key) AS idempotency_key
       FROM orders
       WHERE source = $1 AND source_order_id = $2`,
      [source, sourceOrderId],
    );
    expect(stored.rows[0]).toEqual({
      count: 1,
      idempotency_key: first.rows[0]!.idempotency_key,
    });
  });
});
