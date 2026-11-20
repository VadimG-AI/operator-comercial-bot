import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import {
  buildAiOrderDraft,
  persistPendingAiOrder,
} from "../../src/orders/aiOrderDraft.js";
import type { RuntimeKnowledge } from "../../src/ai/runtimeKnowledge.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const knowledge: RuntimeKnowledge = {
  products: [
    { sku: "SKU-1", name: "Produs aprobat", status: "active", sourceId: "p1" },
  ],
  offers: [
    {
      sku: "SKU-1",
      quantity: 3,
      price: 560,
      deliveryIncluded: true,
      status: "active",
      sourceId: "o1",
    },
  ],
  rules: [],
  adRoutes: [],
};

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE exceptions, jobs, order_lines, orders CASCADE");
});

afterAll(async () => {
  await pool.end();
});

describe("pending AI order persistence", () => {
  test("repeated_inbound_creates_one_pending_order_and_one_line", async () => {
    const conversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations DEFAULT VALUES RETURNING id",
    );
    const result = buildAiOrderDraft(
      {
        inboundMessageId: "33333333-3333-4333-8333-333333333333",
        conversationId: conversation.rows[0]!.id,
        messages: [
          { role: "assistant", text: "3 bucăți costă 560 lei." },
          { role: "customer", text: "Da, accept 3 bucăți." },
          { role: "customer", text: "Sunt Ana Popescu, 060000000." },
          { role: "customer", text: "Adresa: Chișinău, str. Decebal 10." },
        ],
        productSku: "SKU-1",
        quantity: 3,
        offerAccepted: true,
        createdAt: new Date("2026-11-06T12:00:00.000Z"),
      },
      knowledge,
    );
    expect(result.valid).toBe(true);
    if (!result.valid) throw new Error("expected_valid_order_draft");

    const client = await pool.connect();
    let orderId: string;
    try {
      await client.query("BEGIN");
      orderId = await persistPendingAiOrder(client, result.draft);
      const repeatedId = await persistPendingAiOrder(client, result.draft);
      await client.query("COMMIT");
      expect(repeatedId).toBe(orderId);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const counts = await pool.query<{
      orders: string;
      lines: string;
      status: string;
      total_amount: string;
      offer_total: string;
    }>(
      `SELECT count(DISTINCT orders.id)::text AS orders,
              count(order_lines.id)::text AS lines,
              min(orders.status) AS status,
              min(orders.total_amount)::text AS total_amount,
              min(order_lines.offer_total)::text AS offer_total
       FROM orders
       LEFT JOIN order_lines ON order_lines.order_id = orders.id
       WHERE orders.source = 'F' AND orders.source_order_id = $1`,
      ["meta:33333333-3333-4333-8333-333333333333"],
    );

    expect(counts.rows[0]).toEqual({
      orders: "1",
      lines: "1",
      status: "pending_approval",
      total_amount: "560.00",
      offer_total: "560.00",
    });
  });
});
