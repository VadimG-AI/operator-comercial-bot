import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import { createMessageRetentionService } from "../../scripts/prune-messages.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);

beforeAll(async () => runMigrations(pool));
beforeEach(async () => {
  await pool.query("TRUNCATE TABLE message_retention_log, messages, conversations CASCADE");
});
afterAll(async () => pool.end());

describe("raw message retention", () => {
  test("keeps 89-day body and removes 91-day raw content while retaining metadata", async () => {
    const now = new Date("2026-10-20T12:00:00.000Z");
    const conversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations DEFAULT VALUES RETURNING id",
    );
    const conversationId = conversation.rows[0]!.id;
    await pool.query(
      `INSERT INTO messages
         (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at, raw_payload)
       VALUES
         ($1, 'inbound', 'sendpulse', 'legacy', 'age-89', 'mesaj recent', $2, '{"text":"mesaj recent"}'),
         ($1, 'inbound', 'sendpulse', 'legacy', 'age-91', 'mesaj vechi', $3, '{"text":"mesaj vechi","phone":"+37360000000"}')`,
      [
        conversationId,
        new Date(now.getTime() - 89 * 24 * 60 * 60 * 1_000),
        new Date(now.getTime() - 91 * 24 * 60 * 60 * 1_000),
      ],
    );

    const report = await createMessageRetentionService(pool).pruneRawMessages(now);
    expect(report).toEqual({ examined: 1, pruned: 1 });

    const rows = await pool.query<{
      provider_message_id: string;
      body: string | null;
      raw_payload: Record<string, unknown>;
      occurred_at: Date;
    }>("SELECT provider_message_id, body, raw_payload, occurred_at FROM messages ORDER BY provider_message_id");
    expect(rows.rows.find((row) => row.provider_message_id === "age-89")?.body).toBe("mesaj recent");
    const old = rows.rows.find((row) => row.provider_message_id === "age-91")!;
    expect(old.body).toBeNull();
    expect(old.raw_payload).toEqual({});
    expect(old.occurred_at).toEqual(new Date(now.getTime() - 91 * 24 * 60 * 60 * 1_000));

    const log = await pool.query<{ body_sha256: string; provider_message_id: string }>(
      "SELECT body_sha256, provider_message_id FROM message_retention_log",
    );
    expect(log.rows[0]?.provider_message_id).toBe("age-91");
    expect(log.rows[0]?.body_sha256).toMatch(/^[a-f0-9]{64}$/);
  });
});
