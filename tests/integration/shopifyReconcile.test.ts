import { createHmac } from "node:crypto";

import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import type { ShopifyClient, ShopifyOrder } from "../../src/channels/shopify/client.js";
import { createShopifyReconciler } from "../../src/channels/shopify/reconcile.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createEventRepository } from "../../src/db/eventRepository.js";
import { createPool } from "../../src/db/pool.js";
import { registerShopifyWebhook } from "../../src/http/routes/shopifyWebhook.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);

function order(id: string, route?: "S" | "D", pageComplete = true): ShopifyOrder {
  return {
    cursor: new Date(`2026-10-18T12:${id.padStart(2, "0")}:00.000Z`),
    pageComplete,
    payload: {
      id: Number(id),
      created_at: "2026-10-18T12:00:00.000Z",
      note_attributes: route === undefined ? [] : [{ name: "crm_route", value: route }],
      shipping_address: {
        first_name: "Client",
        last_name: id,
        phone: `0600000${id}`,
        address1: "Adresă test",
        city: "Chișinău",
      },
      line_items: [
        { sku: "SKU-1", name: "Produs 1", quantity: 1, price: "249.00" },
      ],
    },
  };
}

class FakeShopifyClient implements ShopifyClient {
  constructor(private readonly orders: readonly ShopifyOrder[]) {}

  async *listOrdersUpdatedSince(_cursor: Date): AsyncIterable<ShopifyOrder> {
    for (const item of this.orders) yield item;
  }
}

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query(
    "TRUNCATE TABLE inbound_events, exceptions, jobs, order_lines, orders, integration_cursors CASCADE",
  );
});

afterAll(async () => {
  await pool.end();
});

describe("Shopify reconciliation", () => {
  test("duplicate signed webhook creates one durable processing job", async () => {
    const secret = "integration-shopify-secret";
    const raw = Buffer.from(JSON.stringify(order("7", "S").payload));
    const hmac = createHmac("sha256", secret).update(raw).digest("base64");
    const repository = createEventRepository(pool);
    const app = Fastify();
    registerShopifyWebhook(app, {
      secret,
      ingestEvent: repository.ingestEvent,
    });
    const request = {
      method: "POST" as const,
      url: "/webhooks/shopify/orders-create",
      headers: {
        "content-type": "application/json",
        "x-shopify-hmac-sha256": hmac,
        "x-shopify-webhook-id": "duplicate-shopify-webhook",
      },
      payload: raw,
    };

    expect((await app.inject(request)).statusCode).toBe(202);
    expect((await app.inject(request)).statusCode).toBe(200);
    await app.close();

    const evidence = await pool.query<{ events: string; jobs: string }>(
      `SELECT
         (SELECT COUNT(*)::text FROM inbound_events
           WHERE provider = 'shopify' AND provider_event_id = 'duplicate-shopify-webhook') AS events,
         (SELECT COUNT(*)::text FROM jobs
           WHERE job_type = 'PROCESS_EVENT') AS jobs`,
    );
    expect(evidence.rows[0]).toEqual({ events: "1", jobs: "1" });
  });

  test("imports missing orders, keeps existing ids, and registers through one path", async () => {
    await pool.query(
      `INSERT INTO orders
         (source, source_order_id, status, channel, created_by_type,
          created_by_id, occurred_at)
       VALUES ('shopify', 'shopify:2', 'draft', 'shopify', 'import', NULL, $1)`,
      [new Date("2026-10-18T12:00:00.000Z")],
    );
    const registerOrder = vi.fn(async () => "written" as const);
    const reconcile = createShopifyReconciler({
      pool,
      client: new FakeShopifyClient([order("1", "S"), order("2", "D")]),
      registerOrder,
    });

    await expect(reconcile(new Date("2026-10-18T00:00:00.000Z"))).resolves.toEqual({
      found: 2,
      imported: 1,
      existing: 1,
      unresolved: 0,
    });
    expect(registerOrder).toHaveBeenCalledTimes(1);

    const imported = await pool.query<{
      id: string;
      source: string;
      page: string | null;
      channel: string;
      created_by_type: string;
      created_by_id: string | null;
      occurred_at: Date;
      total_amount: string;
      idempotency_key: string;
      order_count: string;
    }>(
      `SELECT id, source, page, channel, created_by_type, created_by_id,
              occurred_at, total_amount::text, idempotency_key,
              (SELECT count(*)::text
               FROM orders
               WHERE source = 'shopify' AND source_order_id = 'shopify:1') AS order_count
       FROM orders
       WHERE source = 'shopify' AND source_order_id = 'shopify:1'`,
    );
    expect(imported.rows).toHaveLength(1);
    expect(imported.rows[0]).toMatchObject({
      source: "shopify",
      page: "Skin Look",
      channel: "shopify",
      created_by_type: "import",
      created_by_id: null,
      total_amount: "249.00",
    });
    expect(imported.rows[0]?.occurred_at.toISOString()).toBe(
      "2026-10-18T12:00:00.000Z",
    );
    expect(imported.rows[0]?.idempotency_key).toBeTruthy();
    expect(imported.rows[0]?.order_count).toBe("1");

    const importedId = imported.rows[0]!.id;
    await expect(reconcile(new Date("2026-10-18T00:00:00.000Z"))).resolves.toEqual({
      found: 2,
      imported: 0,
      existing: 2,
      unresolved: 0,
    });
    const rerun = await pool.query<{
      id: string;
      source: string;
      page: string | null;
      channel: string;
      created_by_type: string;
      created_by_id: string | null;
      occurred_at: Date;
      total_amount: string;
      idempotency_key: string;
      order_count: string;
    }>(
      `SELECT id, source, page, channel, created_by_type, created_by_id,
              occurred_at, total_amount::text, idempotency_key,
              (SELECT count(*)::text
               FROM orders
               WHERE source = 'shopify' AND source_order_id = 'shopify:1') AS order_count
       FROM orders
       WHERE source = 'shopify' AND source_order_id = 'shopify:1'`,
    );
    expect(rerun.rows).toEqual(imported.rows);
    expect(rerun.rows[0]?.id).toBe(importedId);
    expect(registerOrder).toHaveBeenCalledTimes(1);
  });

  test("missing S or D attribution is unresolved and never guessed", async () => {
    const registerOrder = vi.fn(async () => "written" as const);
    const reconcile = createShopifyReconciler({
      pool,
      client: new FakeShopifyClient([order("3")]),
      registerOrder,
    });

    await expect(reconcile(new Date("2026-10-18T00:00:00.000Z"))).resolves.toEqual({
      found: 1,
      imported: 0,
      existing: 0,
      unresolved: 1,
    });
    expect(registerOrder).not.toHaveBeenCalled();
    const exceptions = await pool.query<{ code: string }>(
      "SELECT code FROM exceptions",
    );
    expect(exceptions.rows).toEqual([{ code: "missing_shopify_attribution" }]);
  });

  test("cursor advances only when a complete page finishes", async () => {
    const registerOrder = vi.fn(async () => "written" as const);
    const reconcile = createShopifyReconciler({
      pool,
      client: new FakeShopifyClient([
        order("4", "S", false),
        order("5", "S", true),
        order("6", "S", false),
      ]),
      registerOrder,
    });

    await reconcile(new Date("2026-10-18T00:00:00.000Z"));
    const cursor = await pool.query<{ cursor_value: Date }>(
      "SELECT cursor_value FROM integration_cursors WHERE provider = 'shopify_orders'",
    );
    expect(cursor.rows[0]?.cursor_value.toISOString()).toBe(
      "2026-10-18T12:05:00.000Z",
    );
  });
});
