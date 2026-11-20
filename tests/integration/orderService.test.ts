import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import { runDataCoreIntegrity } from "../../src/db/dataCoreIntegrity.js";
import type {
  GoogleSheetsClient,
  SheetOrder,
} from "../../src/orders/googleSheetsClient.js";
import { createOrderService } from "../../src/orders/orderService.js";
import type { Catalog, ValidOrder } from "../../src/orders/types.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const catalog: Catalog = new Map([
  [
    "SKU-1",
    {
      sku: "SKU-1",
      name: "Produs 1",
      offers: new Map([
        [1, 249],
        [2, 498],
        [3, 560],
      ]),
    },
  ],
  ["SKU-2", { sku: "SKU-2", name: "Produs 2", offers: new Map([[1, 199]]) }],
]);

class FakeSheetsClient implements GoogleSheetsClient {
  readonly rows = new Map<string, SheetOrder>();
  readonly appendedOrders: ValidOrder[] = [];
  appendCalls = 0;
  timeoutMode: "none" | "before_write" | "after_write" = "none";

  async findByExternalKey(key: string): Promise<SheetOrder | null> {
    return this.rows.get(key) ?? null;
  }

  async appendOrder(order: ValidOrder): Promise<{ rowNumbers: number[] }> {
    this.appendCalls += 1;
    this.appendedOrders.push(order);
    if (this.timeoutMode === "before_write") {
      throw new Error("timeout");
    }
    const rowNumbers = order.items.map((_, index) => 100 + index);
    this.rows.set(order.externalKey, {
      externalKey: order.externalKey,
      rowNumbers,
    });
    if (this.timeoutMode === "after_write") {
      throw new Error("timeout");
    }
    return { rowNumbers };
  }
}

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query(
    "TRUNCATE TABLE exceptions, jobs, order_lines, orders CASCADE",
  );
});

afterAll(async () => {
  await pool.end();
});

async function seedOrder(options?: {
  externalKey?: string;
  status?: "approved" | "pending_approval";
  items?: Array<{
    sku: string;
    quantity: number;
    unitPrice: number;
    offerTotal?: number;
  }>;
}): Promise<string> {
  const items = options?.items ?? [{ sku: "SKU-1", quantity: 1, unitPrice: 249 }];
  const total = items.reduce((sum, item) => sum + (item.offerTotal ?? item.quantity * item.unitPrice), 0);
  const order = await pool.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, status, customer_name, customer_phone,
        delivery_address, total_amount, currency, channel, created_by_type,
        created_by_id, occurred_at)
     VALUES ('instagram', $1, $2, 'Client Test', '060000000',
             'Adresă de test', $3, 'MDL', 'instagram', 'operator',
             'integration-test-operator', now())
     RETURNING id`,
    [options?.externalKey ?? "conversation-1:order-1", options?.status ?? "approved", total],
  );
  for (const item of items) {
    await pool.query(
      `INSERT INTO order_lines
         (order_id, sku, product_name, quantity, unit_price, offer_total)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        order.rows[0]!.id,
        item.sku,
        item.sku,
        item.quantity,
        item.unitPrice,
        item.offerTotal ?? null,
      ],
    );
  }
  return order.rows[0]!.id;
}

describe("order registration", () => {
  test("does_not_write_pending_approval_order_to_sheets", async () => {
    const orderId = await seedOrder({ status: "pending_approval" });
    const sheets = new FakeSheetsClient();
    const service = createOrderService({ pool, catalog, sheets });

    await expect(service.registerOrder(orderId)).resolves.toBe("needs_operator");

    expect(sheets.appendCalls).toBe(0);
    const row = await pool.query<{ status: string; sheet_status: string }>(
      "SELECT status, sheet_status FROM orders WHERE id=$1",
      [orderId],
    );
    expect(row.rows[0]).toEqual({ status: "pending_approval", sheet_status: "pending" });
  });

  test("three_unit_bundle_keeps_exact_total_in_database_and_order_payload", async () => {
    const orderId = await seedOrder({
      externalKey: "bundle-560",
      items: [
        { sku: "SKU-1", quantity: 3, unitPrice: 186.67, offerTotal: 560 },
      ],
    });
    const sheets = new FakeSheetsClient();
    const service = createOrderService({ pool, catalog, sheets });

    await expect(service.registerOrder(orderId)).resolves.toBe("written");

    const persisted = await pool.query<{ total_amount: string }>(
      "SELECT total_amount::text FROM orders WHERE id = $1",
      [orderId],
    );
    const integrity = await runDataCoreIntegrity(pool);
    expect(persisted.rows[0]?.total_amount).toBe("560.00");
    expect(integrity.checks.find((check) => check.name === "total_mismatch")?.count).toBe(0);
    expect(sheets.appendedOrders[0]?.totalAmount).toBe(560);
    expect(sheets.appendedOrders[0]?.items[0]?.offerTotal).toBe(560);
  });

  test("two_executions_append_one_multi_product_order_with_operator_ai", async () => {
    const orderId = await seedOrder({
      items: [
        { sku: "SKU-1", quantity: 2, unitPrice: 249 },
        { sku: "SKU-2", quantity: 1, unitPrice: 199 },
      ],
    });
    const sheets = new FakeSheetsClient();
    const service = createOrderService({ pool, catalog, sheets });

    await expect(service.registerOrder(orderId)).resolves.toBe("written");
    await expect(service.registerOrder(orderId)).resolves.toBe("already_written");

    expect(sheets.appendCalls).toBe(1);
    expect(sheets.rows.get("conversation-1:order-1")?.rowNumbers).toEqual([
      100, 101,
    ]);
  });

  test("unknown_sku_or_catalog_price_mismatch_needs_operator", async () => {
    const unknownId = await seedOrder({
      externalKey: "unknown-order",
      items: [{ sku: "UNKNOWN", quantity: 1, unitPrice: 249 }],
    });
    const mismatchId = await seedOrder({
      externalKey: "mismatch-order",
      items: [{ sku: "SKU-1", quantity: 1, unitPrice: 250 }],
    });
    const sheets = new FakeSheetsClient();
    const service = createOrderService({ pool, catalog, sheets });

    await expect(service.registerOrder(unknownId)).resolves.toBe("needs_operator");
    await expect(service.registerOrder(mismatchId)).resolves.toBe(
      "needs_operator",
    );
    expect(sheets.appendCalls).toBe(0);
  });

  test("timeout_before_write_returns_retry_and_enqueues_no_confirmation", async () => {
    const orderId = await seedOrder();
    const sheets = new FakeSheetsClient();
    sheets.timeoutMode = "before_write";
    const service = createOrderService({ pool, catalog, sheets });

    await expect(service.registerOrder(orderId)).resolves.toBe("retry");

    const confirmationJobs = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM jobs
       WHERE job_type = 'SEND_ORDER_CONFIRMATION'`,
    );
    expect(confirmationJobs.rows[0]?.count).toBe("0");
  });

  test("ambiguous_timeout_reconciles_existing_key_without_second_append", async () => {
    const orderId = await seedOrder();
    const sheets = new FakeSheetsClient();
    sheets.timeoutMode = "after_write";
    const service = createOrderService({ pool, catalog, sheets });

    await expect(service.registerOrder(orderId)).resolves.toBe("written");
    await expect(service.registerOrder(orderId)).resolves.toBe("already_written");
    expect(sheets.appendCalls).toBe(1);
  });

  test("stale_writing_order_reconciles_existing_external_key_after_worker_crash", async () => {
    const orderId = await seedOrder({ externalKey: "crash-after-writing" });
    await pool.query(
      `UPDATE orders SET sheet_status='writing',
         updated_at=now() - interval '10 minutes' WHERE id=$1`,
      [orderId],
    );
    const sheets = new FakeSheetsClient();
    sheets.rows.set("crash-after-writing", {
      externalKey: "crash-after-writing",
      rowNumbers: [321],
    });
    const service = createOrderService({ pool, catalog, sheets });

    await expect(service.registerOrder(orderId)).resolves.toBe("already_written");

    const stored = await pool.query<{ sheet_status: string; sheet_row_numbers: number[] }>(
      "SELECT sheet_status, sheet_row_numbers FROM orders WHERE id=$1",
      [orderId],
    );
    expect(stored.rows[0]).toEqual({ sheet_status: "written", sheet_row_numbers: [321] });
    expect(sheets.appendCalls).toBe(0);
  });

  test("stale_writing_reconciles_existing_key_before_catalog_price_mismatch", async () => {
    const orderId = await seedOrder({ externalKey: "crash-before-reconcile" });
    await pool.query(
      `UPDATE orders SET sheet_status='writing',
         updated_at=now() - interval '10 minutes' WHERE id=$1`,
      [orderId],
    );
    const sheets = new FakeSheetsClient();
    sheets.rows.set("crash-before-reconcile", {
      externalKey: "crash-before-reconcile",
      rowNumbers: [654],
    });
    const changedCatalog: Catalog = new Map([
      ["SKU-1", { sku: "SKU-1", name: "Produs 1", offers: new Map([[1, 250]]) }],
    ]);
    const service = createOrderService({ pool, catalog: changedCatalog, sheets });

    await expect(service.registerOrder(orderId)).resolves.toBe("already_written");

    const stored = await pool.query<{ sheet_status: string; sheet_row_numbers: number[] }>(
      "SELECT sheet_status, sheet_row_numbers FROM orders WHERE id=$1",
      [orderId],
    );
    expect(stored.rows[0]).toEqual({ sheet_status: "written", sheet_row_numbers: [654] });
    expect(sheets.appendCalls).toBe(0);
  });

  test("confirmation_job_exists_only_after_sheet_receipt_is_stored", async () => {
    const orderId = await seedOrder();
    const sheets = new FakeSheetsClient();
    const service = createOrderService({ pool, catalog, sheets });

    await expect(service.registerOrder(orderId)).resolves.toBe("written");

    const evidence = await pool.query<{
      effect_key: string;
      sheet_row_numbers: number[];
      sheet_status: string;
    }>(
      `SELECT orders.sheet_status, orders.sheet_row_numbers, jobs.effect_key
       FROM orders
       JOIN jobs ON jobs.payload->>'orderId' = orders.id::text
       WHERE orders.id = $1 AND jobs.job_type = 'SEND_ORDER_CONFIRMATION'`,
      [orderId],
    );
    expect(evidence.rows[0]).toEqual({
      sheet_status: "written",
      sheet_row_numbers: [100],
      effect_key: `confirm-order:${orderId}`,
    });
  });
});


describe("stuck CRM write escalation (audit C-5, 2026-11-10)", () => {
  test("a retry order goes to needs_operator once, with an exception and an operator card", async () => {
    const orderId = await seedOrder({ externalKey: "conversation-c5:order-1" });
    const contact = await pool.query<{ id: string }>("INSERT INTO contacts DEFAULT VALUES RETURNING id");
    const conversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
      [contact.rows[0]!.id],
    );
    const conversationId = conversation.rows[0]!.id;
    await pool.query(
      "UPDATE orders SET conversation_id = $2, sheet_status = 'retry' WHERE id = $1",
      [orderId, conversationId],
    );
    const service = createOrderService({ pool, catalog, sheets: new FakeSheetsClient() });

    await expect(service.escalateStuckWrite(orderId, "sheet_write_retry_exhausted")).resolves.toBe(true);
    await expect(service.escalateStuckWrite(orderId, "sheet_write_retry_exhausted")).resolves.toBe(false);

    const order = await pool.query<{ sheet_status: string; sheet_last_error_code: string }>(
      "SELECT sheet_status, sheet_last_error_code FROM orders WHERE id = $1",
      [orderId],
    );
    expect(order.rows[0]).toEqual({
      sheet_status: "needs_operator",
      sheet_last_error_code: "sheet_write_retry_exhausted",
    });
    const exceptions = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM exceptions WHERE order_id = $1",
      [orderId],
    );
    expect(exceptions.rows[0]?.count).toBe(1);
    const cards = await pool.query<{ reason_code: string; recommended_action_code: string; state: string }>(
      `SELECT handoff.reason_code, handoff.recommended_action_code, conversation.state
       FROM operator_handoffs AS handoff
       JOIN conversations AS conversation ON conversation.id = handoff.conversation_id
       WHERE handoff.conversation_id = $1`,
      [conversationId],
    );
    expect(cards.rows).toEqual([{
      reason_code: "order_confirmation_requires_operator",
      recommended_action_code: "register_order_in_crm",
      state: "NEEDS_OPERATOR",
    }]);
  });

  test("an order that is not in retry is left alone", async () => {
    const orderId = await seedOrder({ externalKey: "conversation-c5:order-2" });
    const service = createOrderService({ pool, catalog, sheets: new FakeSheetsClient() });

    await expect(service.escalateStuckWrite(orderId, "sheet_write_retry_exhausted")).resolves.toBe(false);
  });
});
