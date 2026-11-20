import { readFileSync } from "node:fs";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { runDataCoreIntegrity } from "../../src/db/dataCoreIntegrity.js";
import { createDeliveryRepository } from "../../src/db/deliveryRepository.js";
import {
  LEGACY_ORDER_SOURCE,
  importLegacyOrders,
  type LegacyOrderInput,
} from "../../src/db/legacyOrderImport.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const adminUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const databaseName = `b04_import_${process.pid}`;
const admin = new Pool({ connectionString: adminUrl });
const databaseUrl = adminUrl.replace(/\/[^/]+$/, `/${databaseName}`);
let pool: Pool;

const set = JSON.parse(
  readFileSync("fixtures/orders/b04-acceptance-set.json", "utf8"),
) as { orders: LegacyOrderInput[] };

function byRef(orderRef: string): LegacyOrderInput {
  const order = set.orders.find((candidate) => candidate.orderRef === orderRef);
  if (order === undefined) {
    throw new Error(`missing fixture ${orderRef}`);
  }
  return order;
}

async function orderRow(orderRef: string) {
  const result = await pool.query(
    `SELECT * FROM orders WHERE source = $1 AND source_order_id = $2`,
    [LEGACY_ORDER_SOURCE, orderRef],
  );
  return result.rows[0];
}

beforeAll(async () => {
  await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
  await admin.query(`CREATE DATABASE ${databaseName}`);
  pool = createPool(databaseUrl);
  await runMigrations(pool);
  await importLegacyOrders(pool, set.orders);
});

afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
  await admin.end();
});

describe("B04 legacy order import", () => {
  test("the anonymized set holds 20 orders and 27 lines", () => {
    expect(set.orders).toHaveLength(20);
    expect(set.orders.flatMap((order) => order.lines)).toHaveLength(27);
  });

  test("all 20 orders and 27 lines enter with totals derived from lines", async () => {
    const orders = await pool.query(
      `SELECT count(*)::int AS orders, sum(total_amount)::numeric AS total
       FROM orders WHERE source = $1`,
      [LEGACY_ORDER_SOURCE],
    );
    const lines = await pool.query(
      `SELECT count(*)::int AS lines FROM order_lines`,
    );
    const expected = set.orders
      .flatMap((order) => order.lines)
      .reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
    expect(orders.rows[0].orders).toBe(20);
    expect(lines.rows[0].lines).toBe(27);
    expect(Number(orders.rows[0].total)).toBe(expected);
  });

  test("a second identical import creates nothing", async () => {
    const result = await importLegacyOrders(pool, set.orders);
    expect(result).toEqual({
      imported: 0,
      skipped: 20,
      changed: 0,
    });
    const exceptions = await pool.query(
      `SELECT count(*)::int AS count FROM exceptions`,
    );
    expect(exceptions.rows[0].count).toBe(1);
  });

  test("a changed source row is flagged once and never overwrites the order", async () => {
    const original = byRef("TEST-003");
    const changed = { ...original, sourceFingerprint: "CHANGED00000" };
    await importLegacyOrders(pool, [changed]);
    await importLegacyOrders(pool, [changed]);
    const row = await orderRow("TEST-003");
    expect(Number(row.total_amount)).toBe(264);
    const exceptions = await pool.query(
      `SELECT count(*)::int AS count FROM exceptions
       WHERE code = 'legacy_source_changed' AND order_id = $1`,
      [row.id],
    );
    expect(exceptions.rows[0].count).toBe(1);
    await pool.query(
      `DELETE FROM exceptions WHERE code = 'legacy_source_changed'`,
    );
  });

  test("every source field survives on the order, its lines or the raw record", async () => {
    for (const source of set.orders) {
      const row = await orderRow(source.orderRef);
      const record = await pool.query(
        `SELECT raw, source_fingerprint FROM legacy_import_records WHERE order_id = $1`,
        [row.id],
      );
      expect(record.rows[0].raw).toEqual(source);
      expect(record.rows[0].source_fingerprint).toBe(source.sourceFingerprint);
      expect(row.legacy_status).toBe(source.statusRaw);
      expect(row.courier_raw).toBe(source.courierRaw);
      expect(row.page_raw).toBe(source.pageRaw);
      expect(row.customer_name).toBe(source.clientAnon);
      expect(row.delivery_address).toBe(source.addressAnon);
    }
  });

  test("the line source and variant stay on the line (upsell does not rewrite origin)", async () => {
    const row = await orderRow("TEST-007");
    const lines = await pool.query(
      `SELECT line_no, sku, source_code, variant
       FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
      [row.id],
    );
    expect(lines.rows).toEqual([
      { line_no: 1, sku: "C435-2", source_code: "F", variant: "#2" },
      { line_no: 2, sku: "L141109", source_code: "O", variant: null },
    ]);
    expect(row.channel).toBe("F");
  });

  test("page and source stay distinct and an unmapped page is not guessed", async () => {
    const siteOnSkin = await orderRow("TEST-020");
    expect(siteOnSkin.page).toBe("Skin Look");
    expect(siteOnSkin.channel).toBe("S");

    const unmapped = await orderRow("TEST-019");
    expect(unmapped.page).toBeNull();
    const exceptions = await pool.query(
      `SELECT code, status, order_id FROM exceptions`,
    );
    expect(exceptions.rows).toEqual([
      { code: "legacy_page_unmapped", status: "open", order_id: unmapped.id },
    ]);
  });

  test("legacy couriers map to canonical codes and raw aliases stay", async () => {
    const expected: Record<string, string | null> = {
      "TEST-002": "qcn",
      "TEST-001": "posta_moldovei",
      "TEST-004": "nova_post",
      "TEST-017": "fan_courier",
      "TEST-018": "evs_curier",
      "TEST-019": null,
    };
    for (const [orderRef, courier] of Object.entries(expected)) {
      expect((await orderRow(orderRef)).courier).toBe(courier);
    }
  });

  test("legacy status never creates a delivery or a payment", async () => {
    const counts = await pool.query(
      `SELECT (SELECT count(*)::int FROM deliveries) AS deliveries,
              (SELECT count(*)::int FROM payments) AS payments,
              (SELECT count(*)::int FROM inventory_movements) AS movements`,
    );
    expect(counts.rows[0]).toEqual({ deliveries: 0, payments: 0, movements: 0 });
    expect((await orderRow("TEST-002")).status).toBe("refused_legacy");
    expect((await orderRow("TEST-005")).status).toBe("handed_to_courier_legacy");
  });

  test("the same customer phone reuses one contact and each order points to its client", async () => {
    const contacts = await pool.query(
      `SELECT count(*)::int AS count FROM contacts`,
    );
    expect(contacts.rows[0].count).toBe(20);
    const missing = await pool.query(
      `SELECT count(*)::int AS count FROM orders
       WHERE source = $1 AND contact_id IS NULL`,
      [LEGACY_ORDER_SOURCE],
    );
    expect(missing.rows[0].count).toBe(0);
  });

  test("order status history starts at import and records later changes append-only", async () => {
    const row = await orderRow("TEST-013");
    await pool.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [
      row.id,
    ]);
    const events = await pool.query(
      `SELECT old_status, new_status FROM order_status_events
       WHERE order_id = $1 ORDER BY recorded_at, id`,
      [row.id],
    );
    expect(events.rows).toEqual([
      { old_status: null, new_status: "on_hold" },
      { old_status: "on_hold", new_status: "cancelled" },
    ]);
    await expect(
      pool.query(`UPDATE order_status_events SET new_status = 'x'`),
    ).rejects.toThrow(/append_only/);
    await expect(pool.query(`DELETE FROM order_status_events`)).rejects.toThrow(
      /append_only/,
    );
    await pool.query(`UPDATE orders SET status = 'on_hold' WHERE id = $1`, [
      row.id,
    ]);
  });

  test("delivery progress does not change the order status and creates no payment", async () => {
    const row = await orderRow("TEST-006");
    const deliveries = createDeliveryRepository(pool);
    const delivery = await deliveries.createDelivery({
      orderId: row.id,
      courier: "qcn",
      externalCode: "QCN-B04-006",
      handedOverAt: new Date("2026-09-30T08:00:00.000Z"),
      sourceType: "import",
      externalEventKey: "b04:handover:006",
    });
    const after = await orderRow("TEST-006");
    expect(after.status).toBe("handed_to_courier_legacy");
    const payments = await pool.query(
      `SELECT count(*)::int AS count FROM payments`,
    );
    expect(payments.rows[0].count).toBe(0);
    expect(delivery.status).toBe("handed_to_courier");
  });

  test("integrity checks are clean and report the catalog gap separately", async () => {
    const report = await runDataCoreIntegrity(pool);
    expect(report.failures).toEqual([]);
    expect(report.checks.map((check) => check.name)).toEqual(
      expect.arrayContaining([
        "orphan_order_lines",
        "orders_without_lines",
        "orders_without_client",
        "duplicate_orders",
        "duplicate_order_lines",
        "total_mismatch",
        "orders_without_status_history",
        "delivery_without_events",
        "delivery_status_contradicts_order",
        "payment_match_without_payment",
      ]),
    );
    expect(report.notes.sku_not_in_catalog).toEqual(expect.any(Number));
  });

  test("integrity checks catch a planted contradiction", async () => {
    const row = await orderRow("TEST-003");
    const deliveries = createDeliveryRepository(pool);
    await deliveries.createDelivery({
      orderId: row.id,
      courier: "qcn",
      externalCode: "QCN-B04-003",
      handedOverAt: new Date("2026-07-18T08:00:00.000Z"),
      sourceType: "import",
      externalEventKey: "b04:handover:003",
    });
    const report = await runDataCoreIntegrity(pool);
    expect(report.failures).toEqual([
      { name: "delivery_status_contradicts_order", count: 1 },
    ]);
  });
});
