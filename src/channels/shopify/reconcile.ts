import type { Pool } from "pg";

import type { RegistrationResult } from "../../orders/orderService.js";
import { mapShopifyOrder } from "./mapOrder.js";
import type { ShopifyClient } from "./client.js";

export interface ShopifyReconcilerDependencies {
  pool: Pool;
  client: ShopifyClient;
  registerOrder(orderId: string): Promise<RegistrationResult>;
}

export interface ReconciliationResult {
  found: number;
  imported: number;
  existing: number;
  unresolved: number;
}

export function createShopifyReconciler({
  pool,
  client,
  registerOrder,
}: ShopifyReconcilerDependencies): (since: Date) => Promise<ReconciliationResult> {
  return async (since) => {
    const result: ReconciliationResult = {
      found: 0,
      imported: 0,
      existing: 0,
      unresolved: 0,
    };

    for await (const remote of client.listOrdersUpdatedSince(since)) {
      result.found += 1;
      const draft = mapShopifyOrder(remote.payload);
      if (draft.page === undefined) {
        await pool.query(
          `INSERT INTO exceptions (code, details)
           VALUES ('missing_shopify_attribution', $1)`,
          [draft.externalKey],
        );
        result.unresolved += 1;
      } else {
        const db = await pool.connect();
        let orderId: string | undefined;
        try {
          await db.query("BEGIN");
          const inserted = await db.query<{ id: string }>(
            `INSERT INTO orders
               (source, source_order_id, status, customer_name, customer_phone,
                delivery_address, currency, page, channel, created_by_type,
                created_by_id, occurred_at)
             VALUES ('shopify', $1, 'draft', $2, $3, $4, 'MDL', $5,
                     'shopify', 'import', NULL, $6)
             ON CONFLICT (source, source_order_id) DO NOTHING
             RETURNING id`,
            [
              draft.externalKey,
              draft.customerName ?? null,
              draft.phone ?? null,
              draft.address ?? null,
              draft.page,
              draft.createdAt,
            ],
          );
          orderId = inserted.rows[0]?.id;
          if (orderId === undefined) {
            result.existing += 1;
          } else {
            for (const item of draft.items) {
              await db.query(
                `INSERT INTO order_lines
                   (order_id, sku, product_name, quantity, unit_price)
                 VALUES ($1, $2, $3, $4, $5)`,
                [
                  orderId,
                  item.sku ?? "",
                  item.productName ?? item.sku ?? "",
                  item.quantity ?? 0,
                  item.unitPrice ?? 0,
                ],
              );
            }
            result.imported += 1;
          }
          await db.query("COMMIT");
        } catch (error) {
          await db.query("ROLLBACK");
          throw error;
        } finally {
          db.release();
        }
        if (orderId !== undefined) await registerOrder(orderId);
      }

      if (remote.pageComplete) {
        await pool.query(
          `INSERT INTO integration_cursors (provider, cursor_value)
           VALUES ('shopify_orders', $1)
           ON CONFLICT (provider) DO UPDATE SET cursor_value = EXCLUDED.cursor_value,
             updated_at = now()`,
          [remote.cursor],
        );
      }
    }
    return result;
  };
}
