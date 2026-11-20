import type { Pool } from "pg";

export type OrderApprovalResult =
  | "approved"
  | "already_approved"
  | "not_found"
  | "not_pending"
  | "ai_off";

export function createOrderApprovalService(pool: Pool): {
  approveOrder(orderId: string, actor: string): Promise<OrderApprovalResult>;
} {
  return {
    async approveOrder(orderId, actor) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const found = await client.query<{ status: string }>(
          "SELECT status FROM orders WHERE id=$1 FOR UPDATE",
          [orderId],
        );
        const order = found.rows[0];
        if (order === undefined) {
          await client.query("COMMIT");
          return "not_found";
        }
        if (order.status === "approved") {
          await client.query("COMMIT");
          return "already_approved";
        }
        if (order.status !== "pending_approval") {
          await client.query("COMMIT");
          return "not_pending";
        }

        const runtimeSwitch = await client.query<{ enabled: boolean }>(
          `SELECT enabled FROM runtime_switches
           WHERE key='AI_INREGISTREAZA_COMENZI' FOR UPDATE`,
        );
        if (runtimeSwitch.rows[0]?.enabled !== true) {
          await client.query("COMMIT");
          return "ai_off";
        }

        const updated = await client.query(
          `UPDATE orders
           SET status='approved', updated_at=now()
           WHERE id=$1 AND status='pending_approval'`,
          [orderId],
        );
        if (updated.rowCount !== 1) {
          await client.query("COMMIT");
          return "not_pending";
        }
        await client.query(
          `INSERT INTO jobs (job_type, payload, effect_key)
           VALUES ('WRITE_ORDER', jsonb_build_object('orderId', $1::text), $2)
           ON CONFLICT (effect_key) DO NOTHING`,
          [orderId, `write-order:${orderId}`],
        );
        await client.query(
          `INSERT INTO audit_log
             (actor_type, actor_id, action, entity_type, entity_id)
           VALUES ('human', $2, 'order_approved', 'order', $1)`,
          [orderId, actor],
        );
        await client.query("COMMIT");
        return "approved";
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
