import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

const pool = createPool(databaseUrl);

beforeAll(async () => {
  await runMigrations(pool);
});

afterAll(async () => {
  await pool.end();
});

describe("initial database schema", () => {
  test("contains_all_required_tables", async () => {
    const requiredTables = [
      "audit_log",
      "contacts",
      "conversations",
      "conversation_draft_windows",
      "conversation_sales_stage_events",
      "exceptions",
      "inbound_events",
      "jobs",
      "messages",
      "order_lines",
      "orders",
      "operator_handoffs",
      "product_offers",
      "products",
      "provider_links",
      "runtime_switches",
      "runtime_knowledge_state",
      "knowledge_replacement_attempts",
    ];

    const result = await pool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
       ORDER BY table_name`,
    );

    const actualTables = result.rows.map((row) => row.table_name);
    expect(actualTables).toEqual(expect.arrayContaining(requiredTables));
  });

  test("registers migration 023 and safely reruns its additive SQL", async () => {
    const registration = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM schema_migrations
       WHERE name = '023_ai_seller_local_hardening.sql'`,
    );
    expect(registration.rows[0]?.count).toBe(1);

    const migration = await readFile(
      resolve(process.cwd(), "db", "migrations", "023_ai_seller_local_hardening.sql"),
      "utf8",
    );
    await pool.query(migration);
    await pool.query(migration);
    await runMigrations(pool);

    const afterRerun = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM schema_migrations
       WHERE name = '023_ai_seller_local_hardening.sql'`,
    );
    expect(afterRerun.rows[0]?.count).toBe(1);
  });

  test("registers migration 024 and safely reruns its version-aware review uniqueness", async () => {
    const migration = await readFile(
      resolve(process.cwd(), "db", "migrations", "024_shadow_review_knowledge_versions.sql"),
      "utf8",
    );
    await pool.query(migration);
    await pool.query(migration);
    await runMigrations(pool);

    const registration = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM schema_migrations
       WHERE name = '024_shadow_review_knowledge_versions.sql'`,
    );
    expect(registration.rows[0]?.count).toBe(1);
  });

  test("registers migration 025 and safely reruns replacement-attempt identity", async () => {
    const migration = await readFile(
      resolve(process.cwd(), "db", "migrations", "025_knowledge_replacement_attempts.sql"),
      "utf8",
    );
    await pool.query(migration);
    await pool.query(migration);
    await runMigrations(pool);

    const registration = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM schema_migrations
       WHERE name = '025_knowledge_replacement_attempts.sql'`,
    );
    expect(registration.rows[0]?.count).toBe(1);
  });

  test("replacement attempts have durable version identity and contain no customer content", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const contact = await client.query<{ id: string }>(
        "INSERT INTO contacts DEFAULT VALUES RETURNING id",
      );
      const conversation = await client.query<{ id: string }>(
        "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
        [contact.rows[0]!.id],
      );
      const inbound = await client.query<{ id: string }>(
        `INSERT INTO messages
           (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
         VALUES ($1, 'inbound', 'schema-test', 'legacy', $2, 'private customer text', now())
         RETURNING id`,
        [conversation.rows[0]!.id, `replacement-${randomUUID()}`],
      );
      const versionA = "a".repeat(64);
      const versionB = "b".repeat(64);
      const first = await client.query<{ id: string }>(
        `INSERT INTO knowledge_replacement_attempts
           (conversation_id, inbound_message_id, knowledge_version, generation, status)
         VALUES ($1, $2, $3, 5, 'scheduled') RETURNING id`,
        [conversation.rows[0]!.id, inbound.rows[0]!.id, versionA],
      );
      const duplicate = await client.query<{ id: string }>(
        `INSERT INTO knowledge_replacement_attempts
           (conversation_id, inbound_message_id, knowledge_version, generation, status)
         VALUES ($1, $2, $3, 6, 'scheduled')
         ON CONFLICT (conversation_id, inbound_message_id, knowledge_version) DO NOTHING
         RETURNING id`,
        [conversation.rows[0]!.id, inbound.rows[0]!.id, versionA],
      );
      const otherVersion = await client.query<{ id: string }>(
        `INSERT INTO knowledge_replacement_attempts
           (conversation_id, inbound_message_id, knowledge_version, generation, status)
         VALUES ($1, $2, $3, 6, 'scheduled') RETURNING id`,
        [conversation.rows[0]!.id, inbound.rows[0]!.id, versionB],
      );
      const attempts = await client.query<{
        knowledge_version: string;
        generation: string;
        status: string;
      }>(
        `SELECT knowledge_version, generation::text, status
         FROM knowledge_replacement_attempts
         WHERE conversation_id=$1 AND inbound_message_id=$2
         ORDER BY knowledge_version`,
        [conversation.rows[0]!.id, inbound.rows[0]!.id],
      );
      const columns = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema='public' AND table_name='knowledge_replacement_attempts'`,
      );

      expect(first.rows).toHaveLength(1);
      expect(duplicate.rows).toHaveLength(0);
      expect(otherVersion.rows).toHaveLength(1);
      expect(attempts.rows).toEqual([
        { knowledge_version: versionA, generation: "5", status: "scheduled" },
        { knowledge_version: versionB, generation: "6", status: "scheduled" },
      ]);
      expect(columns.rows.map((row) => row.column_name)).not.toEqual(
        expect.arrayContaining([
          "body", "message_text", "customer_name", "phone", "address", "reply_text", "sku",
        ]),
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("preserves a legacy review and permits one review per inbound and knowledge version", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const contact = await client.query<{ id: string }>(
        "INSERT INTO contacts DEFAULT VALUES RETURNING id",
      );
      const conversation = await client.query<{ id: string }>(
        "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
        [contact.rows[0]!.id],
      );
      const inbound = await client.query<{ id: string }>(
        `INSERT INTO messages
           (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
         VALUES ($1, 'inbound', 'schema-test', 'legacy', $2, 'legacy fixture', now())
         RETURNING id`,
        [conversation.rows[0]!.id, `schema-${randomUUID()}`],
      );
      const insertReview = (version?: string) =>
        client.query(
          `INSERT INTO shadow_reviews
             (conversation_id, inbound_message_id, model, prompt_version,
              proposed_reply, decision, source_ids, safety_decision, order_draft,
              input_tokens, output_tokens, total_tokens, hard_failure, knowledge_version)
           VALUES ($1, $2, 'schema-test', 'schema-test', 'Legacy reply',
                   '{}'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb,
                   0, 0, 0, false, COALESCE($3, 'legacy'))`,
          [conversation.rows[0]!.id, inbound.rows[0]!.id, version ?? null],
        );

      await insertReview();
      const migration = await readFile(
        resolve(process.cwd(), "db", "migrations", "024_shadow_review_knowledge_versions.sql"),
        "utf8",
      );
      await client.query(migration);
      await client.query(migration);
      await insertReview("a".repeat(64));
      await client.query("SAVEPOINT duplicate_version");
      await expect(insertReview("a".repeat(64))).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT duplicate_version");

      const versions = await client.query<{ knowledge_version: string }>(
        `SELECT knowledge_version FROM shadow_reviews
         WHERE inbound_message_id = $1 ORDER BY knowledge_version`,
        [inbound.rows[0]!.id],
      );
      expect(versions.rows).toEqual([
        { knowledge_version: "a".repeat(64) },
        { knowledge_version: "legacy" },
      ]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("registers migration 029 and safely reruns channel-scoped identity SQL", async () => {
    const registration = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM schema_migrations
       WHERE name = '029_meta_channel_identity.sql'`,
    );
    expect(registration.rows[0]?.count).toBe(1);

    const migration = await readFile(
      resolve(process.cwd(), "db", "migrations", "029_meta_channel_identity.sql"),
      "utf8",
    );
    await pool.query(migration);
    await pool.query(migration);
    await runMigrations(pool);

    const afterRerun = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM schema_migrations
       WHERE name = '029_meta_channel_identity.sql'`,
    );
    expect(afterRerun.rows[0]?.count).toBe(1);

    const columns = await pool.query<{
      table_name: string;
      column_name: string;
      is_nullable: string;
    }>(
      `SELECT table_name, column_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema='public'
         AND table_name IN ('provider_links', 'messages', 'outbound_replies')
         AND column_name='channel'`,
    );
    expect(columns.rows).toHaveLength(3);
    expect(columns.rows.every((row) => row.is_nullable === "NO")).toBe(true);

    const uniqueConstraints = await pool.query<{
      table_name: string;
      definition: string;
    }>(
      `SELECT relation.relname AS table_name,
              pg_get_constraintdef(constraint_row.oid) AS definition
       FROM pg_constraint AS constraint_row
       JOIN pg_class AS relation ON relation.oid=constraint_row.conrelid
       WHERE constraint_row.contype='u'
         AND relation.relname IN ('provider_links', 'messages')`,
    );
    const definitions = uniqueConstraints.rows.map((row) => row.definition);
    expect(definitions).toContain("UNIQUE (provider, channel, external_id)");
    expect(definitions).toContain("UNIQUE (provider, channel, provider_message_id)");
    expect(definitions).not.toContain("UNIQUE (provider, external_id)");
    expect(definitions).not.toContain("UNIQUE (provider, provider_message_id)");
    expect(migration).toMatch(/rollback[\s\S]*duplicate[- ]precheck/i);
  });

  test("backfills channel identity from legacy links, message payloads, and reply targets", async () => {
    const migration = await readFile(
      resolve(process.cwd(), "db", "migrations", "029_meta_channel_identity.sql"),
      "utf8",
    );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const contact = await client.query<{ id: string }>(
        "INSERT INTO contacts DEFAULT VALUES RETURNING id",
      );
      const conversation = await client.query<{ id: string }>(
        "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
        [contact.rows[0]!.id],
      );
      const linkMeta = `meta-${randomUUID()}`;
      const linkLegacy = `legacy-${randomUUID()}`;
      await client.query(
        `INSERT INTO provider_links
           (provider, channel, external_id, contact_id, conversation_id)
         VALUES ('meta', 'fixture', $1, $2, $3),
                ('sendpulse', 'fixture', $4, $2, $3)`,
        [linkMeta, contact.rows[0]!.id, conversation.rows[0]!.id, linkLegacy],
      );

      const insertMessage = async (
        provider: string,
        providerMessageId: string,
        rawPayload: Record<string, unknown>,
      ) => {
        const result = await client.query<{ id: string }>(
          `INSERT INTO messages
             (conversation_id, direction, provider, channel, provider_message_id,
              body, occurred_at, raw_payload)
           VALUES ($1, 'inbound', $2, 'fixture', $3, 'backfill test', now(), $4::jsonb)
           RETURNING id`,
          [conversation.rows[0]!.id, provider, providerMessageId, JSON.stringify(rawPayload)],
        );
        return result.rows[0]!.id;
      };
      const instagramTargetId = await insertMessage(
        "meta",
        `meta-instagram-${randomUUID()}`,
        { channel: "instagram" },
      );
      const messengerFallbackId = await insertMessage(
        "meta",
        `meta-blank-channel-${randomUUID()}`,
        { channel: "  " },
      );
      const sendpulseInstagramId = await insertMessage(
        "sendpulse",
        `sendpulse-instagram-${randomUUID()}`,
        { channel: "instagram" },
      );
      const sendpulseLegacyId = await insertMessage(
        "sendpulse",
        `sendpulse-blank-channel-${randomUUID()}`,
        { channel: "" },
      );
      const nonStringChannelValues: unknown[] = [
        42,
        true,
        { name: "instagram" },
        ["instagram"],
        null,
      ];
      const nonStringMessageCases: Array<{ id: string; expected: string }> = [];
      for (const [index, channelValue] of nonStringChannelValues.entries()) {
        const metaId = await insertMessage(
          "meta",
          `meta-non-string-channel-${index}-${randomUUID()}`,
          { channel: channelValue },
        );
        const sendpulseId = await insertMessage(
          "sendpulse",
          `sendpulse-non-string-channel-${index}-${randomUUID()}`,
          { channel: channelValue },
        );
        nonStringMessageCases.push(
          { id: metaId, expected: "messenger" },
          { id: sendpulseId, expected: "legacy" },
        );
      }

      const review = await client.query<{ id: string }>(
        `INSERT INTO shadow_reviews
           (conversation_id, inbound_message_id, model, prompt_version, proposed_reply,
            decision, source_ids, safety_decision, order_draft, input_tokens,
            output_tokens, total_tokens, hard_failure)
         VALUES ($1, $2, 'schema-test', 'schema-test', 'Reply', '{}'::jsonb,
                 '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, 0, 0, 0, false)
         RETURNING id`,
        [conversation.rows[0]!.id, instagramTargetId],
      );
      const replyShadowEffect = `shadow-review-reply:${review.rows[0]!.id}`;
      const replyFollowUpMetaEffect = `follow-up:${messengerFallbackId}:1`;
      const replyFollowUpInstagramEffect = `follow-up:${sendpulseInstagramId}:1`;
      const replyLegacyEffect = `detached-reply:${randomUUID()}`;
      const replyEffects = [
        replyShadowEffect,
        replyFollowUpMetaEffect,
        replyFollowUpInstagramEffect,
        replyLegacyEffect,
      ];
      await client.query(
        `INSERT INTO outbound_replies
           (conversation_id, recipient_id, body, channel, effect_key)
         VALUES ($1, 'recipient', 'Reply', 'fixture', $2),
                ($1, 'recipient', 'Reply', 'fixture', $3),
                ($1, 'recipient', 'Reply', 'fixture', $4),
                ($1, 'recipient', 'Reply', 'fixture', $5)`,
        [conversation.rows[0]!.id, ...replyEffects],
      );

      await client.query("ALTER TABLE provider_links ALTER COLUMN channel DROP NOT NULL");
      await client.query("ALTER TABLE messages ALTER COLUMN channel DROP NOT NULL");
      await client.query("ALTER TABLE outbound_replies ALTER COLUMN channel DROP NOT NULL");
      await client.query(
        "UPDATE provider_links SET channel=NULL WHERE external_id = ANY($1::text[])",
        [[linkMeta, linkLegacy]],
      );
      const messageIds = [
        instagramTargetId,
        messengerFallbackId,
        sendpulseInstagramId,
        sendpulseLegacyId,
        ...nonStringMessageCases.map((message) => message.id),
      ];
      await client.query("UPDATE messages SET channel=NULL WHERE id = ANY($1::uuid[])", [
        messageIds,
      ]);
      await client.query(
        "UPDATE outbound_replies SET channel=NULL WHERE effect_key = ANY($1::text[])",
        [replyEffects],
      );

      await client.query(migration);
      await client.query(migration);

      const links = await client.query<{ external_id: string; channel: string }>(
        "SELECT external_id, channel FROM provider_links WHERE external_id = ANY($1::text[]) ORDER BY external_id",
        [[linkLegacy, linkMeta]],
      );
      expect(links.rows).toEqual([
        { external_id: linkLegacy, channel: "legacy" },
        { external_id: linkMeta, channel: "messenger" },
      ]);
      const messages = await client.query<{ id: string; channel: string }>(
        "SELECT id, channel FROM messages WHERE id = ANY($1::uuid[]) ORDER BY id",
        [messageIds],
      );
      const expectedMessageChannels = {
        [instagramTargetId]: "instagram",
        [messengerFallbackId]: "messenger",
        [sendpulseInstagramId]: "instagram",
        [sendpulseLegacyId]: "legacy",
        ...Object.fromEntries(
          nonStringMessageCases.map((message) => [message.id, message.expected]),
        ),
      };
      expect(Object.fromEntries(messages.rows.map((row) => [row.id, row.channel]))).toEqual(
        expectedMessageChannels,
      );
      const replies = await client.query<{ effect_key: string; channel: string }>(
        "SELECT effect_key, channel FROM outbound_replies WHERE effect_key = ANY($1::text[])",
        [replyEffects],
      );
      expect(Object.fromEntries(replies.rows.map((row) => [row.effect_key, row.channel]))).toEqual({
        [replyShadowEffect]: "instagram",
        [replyFollowUpMetaEffect]: "messenger",
        [replyFollowUpInstagramEffect]: "instagram",
        [replyLegacyEffect]: "legacy",
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("adds nullable current sales stage and legacy-compatible knowledge versions", async () => {
    const columns = await pool.query<{
      table_name: string;
      column_name: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT table_name, column_name, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND ((table_name = 'conversations'
               AND column_name IN ('sales_stage', 'sales_stage_source_message_id', 'sales_stage_updated_at'))
           OR (table_name IN ('shadow_reviews', 'outbound_replies')
               AND column_name = 'knowledge_version'))`,
    );
    const byColumn = new Map(
      columns.rows.map((row) => [`${row.table_name}.${row.column_name}`, row]),
    );

    expect(byColumn.get("conversations.sales_stage")?.is_nullable).toBe("YES");
    expect(byColumn.get("conversations.sales_stage_source_message_id")?.is_nullable).toBe("YES");
    expect(byColumn.get("conversations.sales_stage_updated_at")?.is_nullable).toBe("YES");
    for (const table of ["shadow_reviews", "outbound_replies"]) {
      expect(byColumn.get(`${table}.knowledge_version`)).toMatchObject({
        is_nullable: "NO",
        column_default: "'legacy'::text",
      });
    }
  });

  test("constrains handoffs to safe columns and controlled codes", async () => {
    const handoffColumns = await pool.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'operator_handoffs'
       ORDER BY ordinal_position`,
    );
    const columns = handoffColumns.rows.map((row) => row.column_name.toLowerCase());
    expect(columns).toEqual(
      expect.arrayContaining([
        "conversation_id",
        "source_inbound_message_id",
        "source_reply_id",
        "reason_code",
        "recommended_action_code",
        "safe_flags",
        "status",
        "created_at",
        "updated_at",
      ]),
    );
    expect(columns).not.toEqual(
      expect.arrayContaining([
        "message",
        "message_text",
        "raw_message",
        "customer_name",
        "phone",
        "address",
        "reply_text",
        "sku",
      ]),
    );

    const invalidReason = await pool.query<{ constraint_name: string }>(
      `SELECT constraint_name
       FROM information_schema.check_constraints
       WHERE constraint_schema = 'public'
         AND constraint_name = 'operator_handoffs_reason_code_check'`,
    );
    const invalidAction = await pool.query<{ constraint_name: string }>(
      `SELECT constraint_name
       FROM information_schema.check_constraints
       WHERE constraint_schema = 'public'
         AND constraint_name = 'operator_handoffs_recommended_action_code_check'`,
    );
    expect(invalidReason.rows).toHaveLength(1);
    expect(invalidAction.rows).toHaveLength(1);
  });

  test("stores one current SHA-256 runtime-knowledge version deterministically", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query<{ knowledge_version: string }>(
        `INSERT INTO runtime_knowledge_state (singleton_key, knowledge_version)
         VALUES (1, $1)
         ON CONFLICT (singleton_key) DO UPDATE
         SET knowledge_version = EXCLUDED.knowledge_version
         RETURNING knowledge_version`,
        ["a".repeat(64)],
      );
      expect(inserted.rows[0]?.knowledge_version).toBe("a".repeat(64));

      await client.query("SAVEPOINT duplicate_singleton");
      await expect(
        client.query(
          `INSERT INTO runtime_knowledge_state (singleton_key, knowledge_version)
           VALUES (1, $1)`,
          ["b".repeat(64)],
        ),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT duplicate_singleton");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
