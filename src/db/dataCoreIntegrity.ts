import type { Pool } from "pg";

export interface IntegrityCheck {
  name: string;
  count: number;
}

export interface IntegrityReport {
  checks: IntegrityCheck[];
  failures: IntegrityCheck[];
  notes: {
    sku_not_in_catalog: number;
    open_legacy_exceptions: number;
  };
}

// Fiecare interogare numără rândurile care încalcă regula; rezultatul corect este 0.
const CHECKS: Record<string, string> = {
  orphan_order_lines: `
    SELECT count(*) FROM order_lines AS line
    LEFT JOIN orders ON orders.id = line.order_id
    WHERE orders.id IS NULL`,
  orders_without_lines: `
    SELECT count(*) FROM orders
    WHERE NOT EXISTS (SELECT 1 FROM order_lines WHERE order_id = orders.id)`,
  orders_without_client: `
    SELECT count(*) FROM orders
    WHERE contact_id IS NULL AND conversation_id IS NULL`,
  duplicate_orders: `
    SELECT count(*) FROM (
      SELECT source, source_order_id FROM orders
      WHERE source_order_id IS NOT NULL
      GROUP BY source, source_order_id HAVING count(*) > 1
    ) AS duplicates`,
  duplicate_order_lines: `
    SELECT count(*) FROM (
      SELECT order_id, line_no FROM order_lines
      WHERE line_no IS NOT NULL
      GROUP BY order_id, line_no HAVING count(*) > 1
    ) AS duplicates`,
  duplicate_import_records: `
    SELECT count(*) FROM (
      SELECT source, source_order_id FROM legacy_import_records
      GROUP BY source, source_order_id HAVING count(*) > 1
    ) AS duplicates`,
  total_mismatch: `
    SELECT count(*) FROM orders
    WHERE total_amount <> COALESCE(
      (SELECT sum(COALESCE(offer_total, quantity * unit_price))
       FROM order_lines WHERE order_id = orders.id),
      0)`,
  orders_without_status_history: `
    SELECT count(*) FROM orders
    WHERE NOT EXISTS (SELECT 1 FROM order_status_events WHERE order_id = orders.id)`,
  status_history_out_of_sync: `
    SELECT count(*) FROM orders
    WHERE status <> (
      SELECT new_status FROM order_status_events
      WHERE order_id = orders.id ORDER BY id DESC LIMIT 1)`,
  delivery_without_events: `
    SELECT count(*) FROM deliveries
    WHERE NOT EXISTS (SELECT 1 FROM delivery_events WHERE delivery_id = deliveries.id)`,
  delivery_status_contradicts_order: `
    SELECT count(*) FROM deliveries
    JOIN orders ON orders.id = deliveries.order_id
    WHERE orders.status IN ('pre_order', 'on_hold', 'cancelled')`,
  courier_differs_from_delivery: `
    SELECT count(*) FROM deliveries
    JOIN orders ON orders.id = deliveries.order_id
    WHERE orders.courier IS NOT NULL AND orders.courier <> deliveries.courier`,
  payment_match_without_payment: `
    SELECT count(*) FROM payment_matches AS match
    LEFT JOIN payments ON payments.id = match.payment_id
    WHERE payments.id IS NULL`,
  matched_payment_on_undelivered_order: `
    SELECT count(*) FROM payment_matches AS match
    JOIN orders ON orders.id = match.order_id
    WHERE match.status = 'matched'
      AND orders.status IN ('pre_order', 'on_hold', 'cancelled')`,
};

async function count(pool: Pool, sql: string): Promise<number> {
  const result = await pool.query<{ count: string }>(sql);
  return Number(result.rows[0]?.count ?? 0);
}

export async function runDataCoreIntegrity(pool: Pool): Promise<IntegrityReport> {
  const checks: IntegrityCheck[] = [];
  for (const [name, sql] of Object.entries(CHECKS)) {
    checks.push({ name, count: await count(pool, sql) });
  }
  return {
    checks,
    failures: checks.filter((check) => check.count > 0),
    notes: {
      sku_not_in_catalog: await count(
        pool,
        `SELECT count(DISTINCT sku) FROM order_lines
         WHERE NOT EXISTS (SELECT 1 FROM products WHERE products.sku = order_lines.sku)`,
      ),
      open_legacy_exceptions: await count(
        pool,
        `SELECT count(*) FROM exceptions
         WHERE status = 'open' AND code LIKE 'legacy_%'`,
      ),
    },
  };
}
