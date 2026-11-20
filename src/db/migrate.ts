import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { Pool } from "pg";

const migrations = [
  "001_initial.sql",
  "002_outbound_replies.sql",
  "003_order_sheet_receipts.sql",
  "004_shopify_reconciliation.sql",
  "005_reply_approvals.sql",
  "006_sendpulse_cleanup.sql",
  "007_metrics_alerts.sql",
  "008_message_retention.sql",
  "009_shadow_reviews.sql",
  "010_data_core_catalog.sql",
  "011_contact_phone_identity.sql",
  "012_order_totals_idempotency.sql",
  "013_order_provenance.sql",
  "014_conversation_escalation.sql",
  "015_customer_tasks_calls.sql",
  "016_customer_task_integrity.sql",
  "017_delivery_events.sql",
  "018_payments.sql",
  "019_payment_match_integrity.sql",
  "020_inventory_movements.sql",
  "021_inventory_integrity.sql",
  "022_legacy_order_fields.sql",
  "023_ai_seller_local_hardening.sql",
  "024_shadow_review_knowledge_versions.sql",
  "025_knowledge_replacement_attempts.sql",
  "026_order_offer_totals.sql",
  "027_conversation_sales_state.sql",
  "028_conversation_offer_snapshots.sql",
  "029_meta_channel_identity.sql",
  "030_crm_users.sql",
  "031_order_comment.sql",
  "032_crm_status_sheet_sync.sql",
] as const;

export async function runMigrations(pool: Pool): Promise<void> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(734_003_001)");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    for (const migration of migrations) {
      const alreadyApplied = await client.query(
        "SELECT 1 FROM schema_migrations WHERE name = $1",
        [migration],
      );
      if (alreadyApplied.rowCount !== 0) {
        continue;
      }

      const sql = await readFile(
        resolve(process.cwd(), "db", "migrations", migration),
        "utf8",
      );
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
        migration,
      ]);
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
