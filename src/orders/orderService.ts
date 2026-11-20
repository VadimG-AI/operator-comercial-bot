import type { Pool, PoolClient } from "pg";

import type { GoogleSheetsClient } from "./googleSheetsClient.js";
import type { Catalog, OrderDraft, OrderItemDraft, ValidationIssue } from "./types.js";
import { validateOrderDraft } from "./validateOrder.js";
import { recordOperatorHandoff } from "../db/conversationWorkflowRepository.js";

export type RegistrationResult = "written" | "already_written" | "retry" | "needs_operator";

const WRITING_RECOVERY_TIMEOUT_MS = 5 * 60_000;

interface Dependencies {
  pool: Pool;
  catalog: Catalog;
  sheets: GoogleSheetsClient;
}

interface OrderRow {
  id: string;
  source: string;
  source_order_id: string | null;
  status: string;
  customer_name: string | null;
  customer_phone: string | null;
  delivery_address: string | null;
  page: string | null;
  conversation_id?: string | null;
  created_at: Date;
  updated_at: Date;
  sheet_status: string;
}

interface LineRow {
  sku: string;
  product_name: string;
  quantity: number;
  unit_price: string;
  offer_total: string | null;
}

async function saveReceiptAndConfirm(
  client: PoolClient,
  orderId: string,
  rowNumbers: number[],
): Promise<void> {
  await client.query(
    `UPDATE orders
        SET sheet_status = 'written', sheet_row_numbers = $2,
            sheet_written_at = now(), sheet_last_error_code = NULL,
            updated_at = now()
      WHERE id = $1`,
    [orderId, rowNumbers],
  );
  await client.query(
    `INSERT INTO jobs (job_type, payload, effect_key)
     VALUES ('SEND_ORDER_CONFIRMATION', jsonb_build_object('orderId', $1::text), $2)
     ON CONFLICT (effect_key) DO NOTHING`,
    [orderId, `confirm-order:${orderId}`],
  );
}

// O comandă AI acceptată pe oferta istorică a conversației (snapshot) se validează și față de
// acea ofertă, nu doar față de catalogul de azi; altfel cazul Dorina devenea offer_mismatch
// fără ca cineva să afle (audit G-5, 10.11.2026). Catalogul curent rămâne valabil în paralel.
type SnapshotOfferRow = { product_name: string; offers: unknown };

export async function catalogWithConversationSnapshots(
  pool: Pick<Pool, "query">,
  catalog: Catalog,
  conversationId: string | null,
): Promise<Catalog> {
  if (conversationId === null) return catalog;
  const snapshots = await pool.query<SnapshotOfferRow>(
    "SELECT product_name, offers FROM conversation_offer_snapshots WHERE conversation_id = $1",
    [conversationId],
  );
  if (snapshots.rows.length === 0) return catalog;
  const merged = new Map(catalog);
  for (const row of snapshots.rows) {
    const offers = Array.isArray(row.offers) ? row.offers : [];
    for (const raw of offers) {
      const offer = raw as { sku?: unknown; quantity?: unknown; totalPrice?: unknown };
      if (typeof offer.sku !== "string" || typeof offer.quantity !== "number" || typeof offer.totalPrice !== "number") continue;
      const current = merged.get(offer.sku);
      const approved = new Map<number, Set<number>>();
      for (const [quantity, totals] of current?.approvedOfferTotals ?? []) approved.set(quantity, new Set(totals));
      const totals = approved.get(offer.quantity) ?? new Set<number>();
      totals.add(offer.totalPrice);
      approved.set(offer.quantity, totals);
      merged.set(offer.sku, {
        sku: offer.sku,
        name: current?.name ?? row.product_name,
        offers: current?.offers ?? new Map([[offer.quantity, offer.totalPrice]]),
        approvedOfferTotals: approved,
      });
    }
  }
  return merged;
}

export function createOrderService({ pool, catalog, sheets }: Dependencies): {
  registerOrder(orderId: string): Promise<RegistrationResult>;
  escalateStuckWrite(orderId: string, code: string): Promise<boolean>;
} {
  return {
    // O comandă aprobată care nu se poate scrie în CRM nu mai reîncearcă la nesfârșit în tăcere:
    // trece la operator, cu excepție și card „înregistrează comanda în CRM” (audit C-5, 10.11.2026).
    async escalateStuckWrite(orderId: string, code: string): Promise<boolean> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const changed = await client.query<{ conversation_id: string | null }>(
          `UPDATE orders SET sheet_status = 'needs_operator', sheet_last_error_code = $2,
             updated_at = now()
           WHERE id = $1 AND sheet_status = 'retry'
           RETURNING conversation_id`,
          [orderId, code],
        );
        if (changed.rowCount === 0) {
          await client.query("ROLLBACK");
          return false;
        }
        await client.query(
          `INSERT INTO exceptions (order_id, code, details) VALUES ($1, $2, $3)`,
          [orderId, code, "Comanda aprobată nu a putut fi scrisă în CRM; verifică și înregistrează manual."],
        );
        const conversationId = changed.rows[0]?.conversation_id ?? null;
        if (conversationId !== null) {
          const escalated = await client.query(
            `UPDATE conversations
             SET state = 'NEEDS_OPERATOR', escalation_reason_code = $2,
                 escalation_requested_at = now(), human_takeover_at = NULL,
                 manual_pause_until = NULL, updated_at = now()
             WHERE id = $1 AND state = 'AI_ACTIVE'`,
            [conversationId, code],
          );
          if ((escalated.rowCount ?? 0) > 0) {
            await recordOperatorHandoff(client, {
              conversationId,
              reasonCode: "order_confirmation_requires_operator",
              recommendedActionCode: "register_order_in_crm",
              safeFlags: { source: "system", requiresOrderLookup: true },
            });
          }
        }
        await client.query("COMMIT");
        return true;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    async registerOrder(orderId: string): Promise<RegistrationResult> {
      const claim = await pool.connect();
      let order: OrderRow;
      let lines: LineRow[];
      try {
        await claim.query("BEGIN");
        const orderResult = await claim.query<OrderRow>(
          "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
          [orderId],
        );
        const found = orderResult.rows[0];
        if (found === undefined) throw new Error("order_not_found");
        if (found.status !== "approved") {
          await claim.query("COMMIT");
          return "needs_operator";
        }
        if (found.sheet_status === "written") {
          await claim.query("COMMIT");
          return "already_written";
        }
        if (found.sheet_status === "writing") {
          if (Date.now() - found.updated_at.getTime() < WRITING_RECOVERY_TIMEOUT_MS) {
            await claim.query("COMMIT");
            return "retry";
          }
        }
        const lineResult = await claim.query<LineRow>(
          `SELECT sku, product_name, quantity, unit_price::text, offer_total::text
             FROM order_lines WHERE order_id = $1 ORDER BY created_at, id`,
          [orderId],
        );
        order = found;
        lines = lineResult.rows;
        await claim.query(
          "UPDATE orders SET sheet_status = 'writing', updated_at = now() WHERE id = $1",
          [orderId],
        );
        await claim.query("COMMIT");
      } catch (error) {
        await claim.query("ROLLBACK");
        throw error;
      } finally {
        claim.release();
      }

      const draft: OrderDraft = {
        externalKey: order.source_order_id ?? `${order.source}:${order.id}`,
        source: order.source,
        createdAt: order.created_at,
        items: lines.map((line) => {
          const item: OrderItemDraft = {
            sku: line.sku,
            productName: line.product_name,
            quantity: line.quantity,
            unitPrice: Number(line.unit_price),
          };
          if (line.offer_total !== null) item.offerTotal = Number(line.offer_total);
          return item;
        }),
      };
      if (order.customer_name !== null) draft.customerName = order.customer_name;
      if (order.customer_phone !== null) draft.phone = order.customer_phone;
      if (order.delivery_address !== null) draft.address = order.delivery_address;
      if (order.page !== null) draft.page = order.page;

      if (order.sheet_status === "writing") {
        let existing: Awaited<ReturnType<GoogleSheetsClient["findByExternalKey"]>>;
        try {
          existing = await sheets.findByExternalKey(draft.externalKey);
        } catch (error) {
          await pool.query(
            `UPDATE orders SET sheet_last_error_code = $2
               WHERE id = $1 AND sheet_status = 'writing'`,
            [orderId, error instanceof Error ? error.message : "sheet_reconcile_failed"],
          );
          return "retry";
        }
        if (existing !== null) {
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            await saveReceiptAndConfirm(client, orderId, existing.rowNumbers);
            await client.query("COMMIT");
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          } finally {
            client.release();
          }
          return "already_written";
        }
      }

      const validation = validateOrderDraft(
        draft,
        await catalogWithConversationSnapshots(pool, catalog, order.conversation_id ?? null),
      );
      if (Array.isArray(validation)) {
        const issues = validation as ValidationIssue[];
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            `UPDATE orders SET sheet_status = 'needs_operator',
               sheet_last_error_code = $2, updated_at = now() WHERE id = $1`,
            [orderId, issues[0]?.code ?? "invalid_order"],
          );
          for (const issue of issues) {
            await client.query(
              `INSERT INTO exceptions (order_id, code, details)
               VALUES ($1, $2, $3)`,
              [orderId, issue.code, issue.message],
            );
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        return "needs_operator";
      }

      try {
        const existing = await sheets.findByExternalKey(validation.externalKey);
        if (existing !== null) {
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            await saveReceiptAndConfirm(client, orderId, existing.rowNumbers);
            await client.query("COMMIT");
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          } finally {
            client.release();
          }
          return "already_written";
        }

        const receipt = await sheets.appendOrder(validation);
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await saveReceiptAndConfirm(client, orderId, receipt.rowNumbers);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        return "written";
      } catch (error) {
        try {
          const reconciled = await sheets.findByExternalKey(validation.externalKey);
          if (reconciled !== null) {
            const client = await pool.connect();
            try {
              await client.query("BEGIN");
              await saveReceiptAndConfirm(client, orderId, reconciled.rowNumbers);
              await client.query("COMMIT");
            } catch (receiptError) {
              await client.query("ROLLBACK");
              throw receiptError;
            } finally {
              client.release();
            }
            return "written";
          }
        } catch (reconcileError) {
          if (reconcileError instanceof Error && reconcileError.message !== "timeout") {
            throw reconcileError;
          }
        }
        await pool.query(
          `UPDATE orders SET sheet_status = 'retry', sheet_last_error_code = $2,
             updated_at = now() WHERE id = $1`,
          [orderId, error instanceof Error ? error.message : "sheet_write_failed"],
        );
        return "retry";
      }
    },
  };
}
