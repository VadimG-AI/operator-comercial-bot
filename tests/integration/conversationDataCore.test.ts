import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

const pool = createPool(databaseUrl);

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query(
    "TRUNCATE TABLE order_lines, orders, exceptions, messages, conversations, contacts CASCADE",
  );
});

afterAll(async () => {
  await pool.end();
});

describe("conversation data core", () => {
  test("persists a complete contact conversation message order graph without orphans", async () => {
    const contact = await pool.query<{ id: string }>(
      "INSERT INTO contacts (display_name) VALUES ('Synthetic customer') RETURNING id",
    );
    const contactId = contact.rows[0]!.id;
    const conversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
      [contactId],
    );
    const conversationId = conversation.rows[0]!.id;
    const message = await pool.query<{ id: string }>(
      `INSERT INTO messages (conversation_id, direction, provider, channel, body, occurred_at)
       VALUES ($1, 'inbound', 'test', 'legacy', 'Synthetic message', now()) RETURNING id`,
      [conversationId],
    );
    const messageId = message.rows[0]!.id;
    const order = await pool.query<{ id: string }>(
      `INSERT INTO orders
         (source, channel, created_by_type, created_by_id, occurred_at,
          conversation_id, status)
       VALUES ('test', 'integration', 'operator', 'synthetic-operator', now(), $1, 'created')
       RETURNING id`,
      [conversationId],
    );
    const orderId = order.rows[0]!.id;

    const graph = await pool.query<{
      contact_id: string;
      conversation_id: string;
      message_id: string;
      order_id: string;
    }>(
      `SELECT contact.id AS contact_id, conversation.id AS conversation_id,
              message.id AS message_id, order_record.id AS order_id
       FROM contacts AS contact
       JOIN conversations AS conversation ON conversation.contact_id = contact.id
       JOIN messages AS message ON message.conversation_id = conversation.id
       JOIN orders AS order_record ON order_record.conversation_id = conversation.id
       WHERE contact.id = $1`,
      [contactId],
    );
    expect(graph.rows).toEqual([
      {
        contact_id: contactId,
        conversation_id: conversationId,
        message_id: messageId,
        order_id: orderId,
      },
    ]);

    const indexes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = current_schema()
         AND indexname = ANY($1::text[])
       ORDER BY indexname`,
      [[
        "conversations_contact_id_idx",
        "messages_conversation_id_idx",
        "orders_conversation_id_idx",
        "exceptions_conversation_id_idx",
      ]],
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      "conversations_contact_id_idx",
      "exceptions_conversation_id_idx",
      "messages_conversation_id_idx",
      "orders_conversation_id_idx",
    ]);

    await expect(
      pool.query("DELETE FROM contacts WHERE id = $1", [contactId]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  test("persists a conversation exception without creating an order", async () => {
    const contact = await pool.query<{ id: string }>("INSERT INTO contacts DEFAULT VALUES RETURNING id");
    const conversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
      [contact.rows[0]!.id],
    );
    const exception = await pool.query<{ id: string }>(
      `INSERT INTO exceptions (conversation_id, code, details)
       VALUES ($1, 'synthetic_exception', 'Synthetic test exception') RETURNING id`,
      [conversation.rows[0]!.id],
    );
    const stored = await pool.query<{ id: string; conversation_id: string }>(
      "SELECT id, conversation_id FROM exceptions WHERE id = $1",
      [exception.rows[0]!.id],
    );
    const orders = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM orders WHERE conversation_id = $1",
      [conversation.rows[0]!.id],
    );

    expect(stored.rows).toEqual([
      { id: exception.rows[0]!.id, conversation_id: conversation.rows[0]!.id },
    ]);
    expect(orders.rows[0]?.count).toBe(0);
  });

  test("requires escalation metadata for NEEDS_OPERATOR and takeover timestamp for PRELUATA_MANUAL", async () => {
    await expect(
      pool.query("INSERT INTO conversations (state) VALUES ('NEEDS_OPERATOR')"),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      pool.query(
        `INSERT INTO conversations
           (state, escalation_reason_code, escalation_requested_at)
         VALUES ('PRELUATA_MANUAL', 'manual_takeover', now())`,
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("backfills legacy escalations conservatively", async () => {
    const schema = `b04_${randomUUID().replaceAll("-", "")}`;
    const isolatedUrl = new URL(databaseUrl);
    isolatedUrl.searchParams.set("options", `-csearch_path=${schema},public`);
    const isolatedPool = createPool(isolatedUrl.toString());

    await pool.query(`CREATE SCHEMA "${schema}"`);
    try {
      await isolatedPool.query(`
        CREATE TABLE schema_migrations (
          name text PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO schema_migrations (name) VALUES
          ('001_initial.sql'), ('002_outbound_replies.sql'),
          ('003_order_sheet_receipts.sql'), ('004_shopify_reconciliation.sql'),
          ('005_reply_approvals.sql'), ('006_sendpulse_cleanup.sql'),
          ('007_metrics_alerts.sql'), ('008_message_retention.sql'),
          ('009_shadow_reviews.sql'), ('010_data_core_catalog.sql'),
          ('011_contact_phone_identity.sql'), ('012_order_totals_idempotency.sql'),
          ('013_order_provenance.sql'),
          ('015_customer_tasks_calls.sql'), ('016_customer_task_integrity.sql'),
          ('017_delivery_events.sql'), ('018_payments.sql'),
          ('019_payment_match_integrity.sql'), ('020_inventory_movements.sql'),
          ('021_inventory_integrity.sql'), ('022_legacy_order_fields.sql'),
          ('023_ai_seller_local_hardening.sql'),
          ('024_shadow_review_knowledge_versions.sql'),
          ('025_knowledge_replacement_attempts.sql'),
          ('026_order_offer_totals.sql'), ('027_conversation_sales_state.sql'),
          ('028_conversation_offer_snapshots.sql'), ('029_meta_channel_identity.sql');
        CREATE TABLE contacts (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
        CREATE TABLE conversations (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          contact_id uuid REFERENCES contacts(id),
          state text NOT NULL,
          updated_at timestamptz NOT NULL
        );
        CREATE TABLE messages (
          id uuid PRIMARY KEY,
          conversation_id uuid NOT NULL REFERENCES conversations(id)
        );
        CREATE TABLE orders (
          id uuid PRIMARY KEY,
          conversation_id uuid REFERENCES conversations(id)
        );
        CREATE TABLE exceptions (
          id uuid PRIMARY KEY,
          conversation_id uuid REFERENCES conversations(id)
        );
      `);

      const needsAt = new Date("2026-10-29T10:00:00.000Z");
      const manualAt = new Date("2026-10-29T11:00:00.000Z");
      const needsContact = await isolatedPool.query<{ id: string }>(
        "INSERT INTO contacts VALUES (gen_random_uuid()) RETURNING id",
      );
      const manualContact = await isolatedPool.query<{ id: string }>(
        "INSERT INTO contacts VALUES (gen_random_uuid()) RETURNING id",
      );
      await isolatedPool.query(
        `INSERT INTO conversations (contact_id, state, updated_at)
         VALUES ($1, 'NEEDS_OPERATOR', $2), ($3, 'PRELUATA_MANUAL', $4)`,
        [needsContact.rows[0]!.id, needsAt, manualContact.rows[0]!.id, manualAt],
      );

      await runMigrations(isolatedPool);

      const rows = await isolatedPool.query<{
        state: string;
        escalation_reason_code: string | null;
        escalation_requested_at: Date | null;
        human_takeover_at: Date | null;
        updated_at: Date;
      }>(
        `SELECT state,
                to_jsonb(conversation)->>'escalation_reason_code' AS escalation_reason_code,
                (to_jsonb(conversation)->>'escalation_requested_at')::timestamptz AS escalation_requested_at,
                (to_jsonb(conversation)->>'human_takeover_at')::timestamptz AS human_takeover_at,
                updated_at
         FROM conversations AS conversation
         ORDER BY state`,
      );
      expect(rows.rows).toEqual([
        {
          state: "NEEDS_OPERATOR",
          escalation_reason_code: "legacy_needs_operator",
          escalation_requested_at: needsAt,
          human_takeover_at: null,
          updated_at: needsAt,
        },
        {
          state: "PRELUATA_MANUAL",
          escalation_reason_code: "legacy_manual_takeover",
          escalation_requested_at: manualAt,
          human_takeover_at: manualAt,
          updated_at: manualAt,
        },
      ]);
    } finally {
      await isolatedPool.end();
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
  });
});
