import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import { createOrderApprovalService } from "../../src/orders/orderApprovalService.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);

beforeAll(async () => runMigrations(pool));

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE audit_log, jobs, order_lines, orders CASCADE");
  await pool.query(
    "UPDATE runtime_switches SET enabled=false WHERE key='AI_INREGISTREAZA_COMENZI'",
  );
});

afterAll(async () => pool.end());

async function seedPendingOrder(): Promise<string> {
  const order = await pool.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, status, customer_name, customer_phone,
        delivery_address, total_amount, channel, created_by_type, created_by_id,
        occurred_at)
     VALUES ('F', $1, 'pending_approval', 'Ana Popescu', '060000000',
             'Chișinău, str. Decebal 10', 560, 'meta', 'ai', 'ai-order-approval', now())
     RETURNING id`,
    [`meta:${crypto.randomUUID()}`],
  );
  await pool.query(
    `INSERT INTO order_lines
       (order_id, sku, product_name, quantity, unit_price, offer_total)
     VALUES ($1, 'SKU-1', 'Produs aprobat', 3, 186.67, 560)`,
    [order.rows[0]!.id],
  );
  return order.rows[0]!.id;
}

describe("order approval service", () => {
  test("switch_off_keeps_order_pending_and_creates_no_write_job", async () => {
    const orderId = await seedPendingOrder();
    const service = createOrderApprovalService(pool);

    await expect(service.approveOrder(orderId, "Owner")).resolves.toBe("ai_off");

    const order = await pool.query<{ status: string }>(
      "SELECT status FROM orders WHERE id=$1",
      [orderId],
    );
    const jobs = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM jobs WHERE job_type='WRITE_ORDER'",
    );
    expect(order.rows[0]?.status).toBe("pending_approval");
    expect(jobs.rows[0]?.count).toBe("0");
  });

  test("approval_enqueues_one_job_and_reapproval_is_idempotent", async () => {
    const orderId = await seedPendingOrder();
    await pool.query(
      "UPDATE runtime_switches SET enabled=true WHERE key='AI_INREGISTREAZA_COMENZI'",
    );
    const service = createOrderApprovalService(pool);

    await expect(service.approveOrder(orderId, "Owner")).resolves.toBe("approved");
    await pool.query(
      "UPDATE runtime_switches SET enabled=false WHERE key='AI_INREGISTREAZA_COMENZI'",
    );
    await expect(service.approveOrder(orderId, "Owner")).resolves.toBe("already_approved");

    const order = await pool.query<{ status: string }>(
      "SELECT status FROM orders WHERE id=$1",
      [orderId],
    );
    const job = await pool.query<{ count: string; payload: { orderId: string } }>(
      `SELECT count(*)::text AS count, min(payload::text)::jsonb AS payload
       FROM jobs WHERE job_type='WRITE_ORDER' AND effect_key=$1`,
      [`write-order:${orderId}`],
    );
    const audit = await pool.query<{ actor_id: string; action: string }>(
      `SELECT actor_id, action FROM audit_log
       WHERE entity_type='order' AND entity_id=$1`,
      [orderId],
    );
    expect(order.rows[0]?.status).toBe("approved");
    expect(job.rows[0]).toEqual({ count: "1", payload: { orderId } });
    expect(audit.rows).toEqual([{ actor_id: "Owner", action: "order_approved" }]);
  });

  test("rejects_orders_that_are_not_pending_approval", async () => {
    const orderId = await seedPendingOrder();
    await pool.query("UPDATE orders SET status='approved' WHERE id=$1", [orderId]);
    await pool.query(
      "UPDATE runtime_switches SET enabled=true WHERE key='AI_INREGISTREAZA_COMENZI'",
    );
    const service = createOrderApprovalService(pool);

    await expect(service.approveOrder(orderId, "Owner")).resolves.toBe("already_approved");
  });
});
