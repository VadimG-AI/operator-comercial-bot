import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { PoolClient } from "pg";

import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import {
  claimDraftWindow,
  closeDraftWindow,
  completeDraftWindow,
  isCurrentGeneratingDraftWindow,
  persistSalesStage,
  recordOperatorHandoff,
  reopenDraftWindowForRetry,
  scheduleDraftWindow,
} from "../../src/db/conversationWorkflowRepository.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

const pool = createPool(databaseUrl);

beforeAll(async () => {
  await runMigrations(pool);
  const migration = await readFile(
    resolve(process.cwd(), "db", "migrations", "023_ai_seller_local_hardening.sql"),
    "utf8",
  );
  await pool.query(migration);
});

afterAll(async () => {
  await pool.end();
});

async function seedConversation(): Promise<{
  conversationId: string;
  inboundMessageId: string;
}> {
  const contact = await pool.query<{ id: string }>(
    "INSERT INTO contacts DEFAULT VALUES RETURNING id",
  );
  const conversation = await pool.query<{ id: string }>(
    "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
    [contact.rows[0]!.id],
  );
  const message = await pool.query<{ id: string }>(
    `INSERT INTO messages
       (conversation_id, direction, provider, channel, provider_message_id, occurred_at)
     VALUES ($1, 'inbound', 'task2-test', 'legacy', $2, $3)
     RETURNING id`,
    [conversation.rows[0]!.id, `task2-${randomUUID()}`, new Date("2026-11-03T10:00:00.000Z")],
  );
  return {
    conversationId: conversation.rows[0]!.id,
    inboundMessageId: message.rows[0]!.id,
  };
}

async function withClient<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await operation(client);
  } finally {
    client.release();
  }
}

describe("conversation workflow repository", () => {
  test("keeps one draft window per conversation and increments generations", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const firstInboundAt = new Date("2026-11-03T10:00:00.000Z");
    const firstDueAt = new Date("2026-11-03T10:05:00.000Z");
    const secondInboundAt = new Date("2026-11-03T10:01:00.000Z");
    const secondDueAt = new Date("2026-11-03T10:06:00.000Z");

    const first = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: firstInboundAt,
        firstInboundAt,
        dueAt: firstDueAt,
      }),
    );
    const second = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: secondInboundAt,
        firstInboundAt: secondInboundAt,
        dueAt: secondDueAt,
      }),
    );

    expect(first).toEqual({ generation: 1, dueAt: firstDueAt });
    expect(second).toEqual({ generation: 2, dueAt: secondDueAt });
    const rows = await pool.query<{
      count: number;
      generation: string;
      first_inbound_at: Date;
      latest_inbound_at: Date;
      due_at: Date;
    }>(
      `SELECT COUNT(*)::int AS count,
              MAX(generation)::text AS generation,
              MIN(first_inbound_at) AS first_inbound_at,
              MIN(latest_inbound_at) AS latest_inbound_at,
              MIN(due_at) AS due_at
       FROM conversation_draft_windows WHERE conversation_id = $1`,
      [conversationId],
    );
    expect(rows.rows[0]).toEqual({
      count: 1,
      generation: "2",
      first_inbound_at: firstInboundAt,
      latest_inbound_at: secondInboundAt,
      due_at: secondDueAt,
    });
  });

  test("stores independent draft windows for different conversations", async () => {
    const firstConversation = await seedConversation();
    const secondConversation = await seedConversation();
    const dueAt = new Date("2026-11-03T10:05:00.000Z");

    await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId: firstConversation.conversationId,
        latestInboundMessageId: firstConversation.inboundMessageId,
        latestInboundAt: new Date("2026-11-03T10:00:00.000Z"),
        firstInboundAt: new Date("2026-11-03T10:00:00.000Z"),
        dueAt,
      }),
    );
    await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId: secondConversation.conversationId,
        latestInboundMessageId: secondConversation.inboundMessageId,
        latestInboundAt: new Date("2026-11-03T10:01:00.000Z"),
        firstInboundAt: new Date("2026-11-03T10:01:00.000Z"),
        dueAt,
      }),
    );

    const rows = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM conversation_draft_windows
       WHERE conversation_id = ANY($1::uuid[])`,
      [[firstConversation.conversationId, secondConversation.conversationId]],
    );
    expect(rows.rows[0]?.count).toBe(2);
  });

  test("returns not_due, stale, and claimed atomically for a due generation", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const dueAt = new Date("2026-11-03T10:05:00.000Z");
    const { generation } = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: new Date("2026-11-03T10:00:00.000Z"),
        firstInboundAt: new Date("2026-11-03T10:00:00.000Z"),
        dueAt,
      }),
    );

    await withClient(async (client) => {
      await expect(
        claimDraftWindow(client, conversationId, generation, new Date("2026-11-03T10:04:59.999Z")),
      ).resolves.toBe("not_due");
      await expect(
        claimDraftWindow(client, conversationId, generation + 1, dueAt),
      ).resolves.toBe("stale");
    });

    const clients = await Promise.all([pool.connect(), pool.connect()]);
    try {
      const outcomes = await Promise.all(
        clients.map((client) => claimDraftWindow(client, conversationId, generation, dueAt)),
      );
      expect(outcomes.sort()).toEqual(["claimed", "stale"]);
    } finally {
      for (const client of clients) client.release();
    }
    await withClient(async (client) => {
      await expect(claimDraftWindow(client, conversationId, generation, dueAt)).resolves.toBe("stale");
    });
  });

  test("claims a generating window again only when its own abandoned claim is resumed", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const firstAt = new Date("2026-11-03T10:00:00.000Z");
    const dueAt = new Date("2026-11-03T10:00:08.000Z");
    const { generation } = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: firstAt,
        firstInboundAt: firstAt,
        dueAt,
      }),
    );
    const windowRow = () =>
      pool.query<{ generation: string; status: string }>(
        "SELECT generation::text, status FROM conversation_draft_windows WHERE conversation_id=$1",
        [conversationId],
      );

    // The first attempt claims the window, then its worker is killed.
    await withClient(async (client) => {
      await expect(claimDraftWindow(client, conversationId, generation, dueAt)).resolves.toBe(
        "claimed",
      );
    });

    await withClient(async (client) => {
      // By default a generating window belongs to another job and stays stale.
      await expect(claimDraftWindow(client, conversationId, generation, dueAt)).resolves.toBe(
        "stale",
      );
      await expect(
        claimDraftWindow(client, conversationId, generation, dueAt, {
          resumeAbandonedClaim: false,
        }),
      ).resolves.toBe("stale");
      // Resuming never reaches a different generation.
      await expect(
        claimDraftWindow(client, conversationId, generation + 1, dueAt, {
          resumeAbandonedClaim: true,
        }),
      ).resolves.toBe("stale");
      // A resumed claim still respects the due time.
      await expect(
        claimDraftWindow(client, conversationId, generation, new Date(dueAt.getTime() - 1), {
          resumeAbandonedClaim: true,
        }),
      ).resolves.toBe("not_due");
      // The retry of the owning job takes its own claim again.
      await expect(
        claimDraftWindow(client, conversationId, generation, dueAt, {
          resumeAbandonedClaim: true,
        }),
      ).resolves.toBe("claimed");
    });
    expect((await windowRow()).rows[0]).toEqual({
      generation: String(generation),
      status: "generating",
    });

    // Once the generation is completed no resume can claim it again.
    await withClient((client) => completeDraftWindow(client, conversationId, generation));
    await withClient(async (client) => {
      await expect(
        claimDraftWindow(client, conversationId, generation, dueAt, {
          resumeAbandonedClaim: true,
        }),
      ).resolves.toBe("stale");
    });
    expect((await windowRow()).rows[0]).toEqual({
      generation: String(generation),
      status: "closed",
    });
  });

  test("does not close a newer generation when an older claim completes", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const firstAt = new Date("2026-11-03T10:00:00.000Z");
    const dueAt = new Date("2026-11-03T10:05:00.000Z");
    const first = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: firstAt,
        firstInboundAt: firstAt,
        dueAt,
      }),
    );
    await withClient((client) => claimDraftWindow(client, conversationId, first.generation, dueAt));

    const laterAt = new Date("2026-11-03T10:01:00.000Z");
    const second = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: laterAt,
        firstInboundAt: laterAt,
        dueAt,
      }),
    );
    await withClient((client) => completeDraftWindow(client, conversationId, first.generation));

    const row = await pool.query<{ generation: string; status: string; first_inbound_at: Date }>(
      `SELECT generation::text, status, first_inbound_at
       FROM conversation_draft_windows WHERE conversation_id = $1`,
      [conversationId],
    );
    expect(second.generation).toBe(first.generation + 1);
    expect(row.rows[0]).toEqual({
      generation: String(second.generation),
      status: "open",
      first_inbound_at: firstAt,
    });
  });

  test("closes only the active draft window and rejects it as a current generation", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const firstAt = new Date("2026-11-03T10:00:00.000Z");
    const dueAt = new Date("2026-11-03T10:00:08.000Z");
    const { generation } = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: firstAt,
        firstInboundAt: firstAt,
        dueAt,
      }),
    );
    await withClient((client) => claimDraftWindow(client, conversationId, generation, dueAt));
    await withClient(async (client) => {
      await expect(
        isCurrentGeneratingDraftWindow(client, conversationId, generation),
      ).resolves.toBe(true);
      await closeDraftWindow(client, conversationId, generation);
      await expect(
        isCurrentGeneratingDraftWindow(client, conversationId, generation),
      ).resolves.toBe(false);
    });

    const row = await pool.query<{ generation: string; status: string }>(
      `SELECT generation::text, status FROM conversation_draft_windows WHERE conversation_id = $1`,
      [conversationId],
    );
    expect(row.rows[0]).toEqual({ generation: String(generation), status: "closed" });
  });

  test("rejects and closes a manually owned generating window by default", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const firstAt = new Date("2026-11-03T10:00:00.000Z");
    const dueAt = new Date("2026-11-03T10:00:08.000Z");
    const { generation } = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: firstAt,
        firstInboundAt: firstAt,
        dueAt,
      }),
    );
    await withClient((client) => claimDraftWindow(client, conversationId, generation, dueAt));
    const takeoverAt = new Date();
    await pool.query(
      `UPDATE conversations
       SET state='PRELUATA_MANUAL', escalation_reason_code='manual_takeover',
           escalation_requested_at=$2, human_takeover_at=$2
       WHERE id=$1`,
      [conversationId, takeoverAt],
    );

    await withClient(async (client) => {
      await expect(
        isCurrentGeneratingDraftWindow(client, conversationId, generation),
      ).resolves.toBe(false);
    });

    const rows = await pool.query<{ state: string; status: string }>(
      `SELECT c.state, w.status
       FROM conversations c JOIN conversation_draft_windows w ON w.conversation_id=c.id
       WHERE c.id=$1`,
      [conversationId],
    );
    expect(rows.rows[0]).toEqual({ state: "PRELUATA_MANUAL", status: "closed" });
  });

  test.each(["PRELUATA_MANUAL", "NEEDS_OPERATOR"] as const)(
    "allows the exact generating window in %s during passive order capture without changing state",
    async (state) => {
      const { conversationId, inboundMessageId } = await seedConversation();
      const firstAt = new Date("2026-11-03T10:00:00.000Z");
      const dueAt = new Date("2026-11-03T10:00:08.000Z");
      const { generation } = await withClient((client) =>
        scheduleDraftWindow(client, {
          conversationId,
          latestInboundMessageId: inboundMessageId,
          latestInboundAt: firstAt,
          firstInboundAt: firstAt,
          dueAt,
        }),
      );
      await withClient((client) => claimDraftWindow(client, conversationId, generation, dueAt));
      const takeoverAt = new Date();
      await pool.query(
        `UPDATE conversations
         SET state=$2, escalation_reason_code='manual_takeover',
             escalation_requested_at=$3, human_takeover_at=$4
         WHERE id=$1`,
        [conversationId, state, takeoverAt, state === "PRELUATA_MANUAL" ? takeoverAt : null],
      );

      await withClient(async (client) => {
        await expect(
          isCurrentGeneratingDraftWindow(client, conversationId, generation, {
            passiveOrderCapture: true,
          }),
        ).resolves.toBe(true);
        await expect(
          isCurrentGeneratingDraftWindow(client, conversationId, generation + 1, {
            passiveOrderCapture: true,
          }),
        ).resolves.toBe(false);
      });

      const rows = await pool.query<{ state: string; status: string }>(
        `SELECT c.state, w.status
         FROM conversations c JOIN conversation_draft_windows w ON w.conversation_id=c.id
         WHERE c.id=$1`,
        [conversationId],
      );
      expect(rows.rows[0]).toEqual({ state, status: "generating" });
    },
  );

  test("keeps the exact closed window current during a passive manual takeover", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const firstAt = new Date("2026-11-03T10:00:00.000Z");
    const dueAt = new Date("2026-11-03T10:00:08.000Z");
    const { generation } = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: firstAt,
        firstInboundAt: firstAt,
        dueAt,
      }),
    );
    await withClient((client) => claimDraftWindow(client, conversationId, generation, dueAt));
    const takeoverAt = new Date();
    await pool.query(
      `UPDATE conversations
       SET state='PRELUATA_MANUAL', escalation_reason_code='manual_takeover',
           escalation_requested_at=$2, human_takeover_at=$2
       WHERE id=$1`,
      [conversationId, takeoverAt],
    );

    await withClient(async (client) => {
      await closeDraftWindow(client, conversationId, generation);
      await expect(
        isCurrentGeneratingDraftWindow(client, conversationId, generation, {
          passiveOrderCapture: true,
        }),
      ).resolves.toBe(true);
      await expect(
        isCurrentGeneratingDraftWindow(client, conversationId, generation + 1, {
          passiveOrderCapture: true,
        }),
      ).resolves.toBe(false);
    });

    const rows = await pool.query<{ state: string; status: string }>(
      `SELECT c.state, w.status
       FROM conversations c JOIN conversation_draft_windows w ON w.conversation_id=c.id
       WHERE c.id=$1`,
      [conversationId],
    );
    expect(rows.rows[0]).toEqual({ state: "PRELUATA_MANUAL", status: "closed" });
  });

  test("rejects and closes a CLOSED conversation during passive order capture", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const firstAt = new Date("2026-11-03T10:00:00.000Z");
    const dueAt = new Date("2026-11-03T10:00:08.000Z");
    const { generation } = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: firstAt,
        firstInboundAt: firstAt,
        dueAt,
      }),
    );
    await withClient((client) => claimDraftWindow(client, conversationId, generation, dueAt));
    await pool.query("UPDATE conversations SET state='CLOSED' WHERE id=$1", [conversationId]);

    await withClient(async (client) => {
      await expect(
        isCurrentGeneratingDraftWindow(client, conversationId, generation, {
          passiveOrderCapture: true,
        }),
      ).resolves.toBe(false);
    });

    const rows = await pool.query<{ state: string; status: string }>(
      `SELECT c.state, w.status
       FROM conversations c JOIN conversation_draft_windows w ON w.conversation_id=c.id
       WHERE c.id=$1`,
      [conversationId],
    );
    expect(rows.rows[0]).toEqual({ state: "CLOSED", status: "closed" });
  });

  test("reopens only the exact generating generation while AI still owns the conversation", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const firstAt = new Date("2026-11-03T10:00:00.000Z");
    const dueAt = new Date("2026-11-03T10:00:08.000Z");
    const first = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: firstAt,
        firstInboundAt: firstAt,
        dueAt,
      }),
    );
    await withClient((client) => claimDraftWindow(client, conversationId, first.generation, dueAt));

    await withClient(async (client) => {
      await client.query("BEGIN");
      await expect(
        reopenDraftWindowForRetry(client, conversationId, first.generation),
      ).resolves.toBe(true);
      await client.query("COMMIT");
    });
    let row = await pool.query<{ generation: string; status: string }>(
      "SELECT generation::text, status FROM conversation_draft_windows WHERE conversation_id=$1",
      [conversationId],
    );
    expect(row.rows[0]).toEqual({ generation: String(first.generation), status: "open" });

    await withClient((client) => claimDraftWindow(client, conversationId, first.generation, dueAt));
    const second = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: new Date(firstAt.getTime() + 1_000),
        firstInboundAt: firstAt,
        dueAt,
      }),
    );
    await withClient(async (client) => {
      await client.query("BEGIN");
      await expect(
        reopenDraftWindowForRetry(client, conversationId, first.generation),
      ).resolves.toBe(false);
      await client.query("COMMIT");
    });
    row = await pool.query<{ generation: string; status: string }>(
      "SELECT generation::text, status FROM conversation_draft_windows WHERE conversation_id=$1",
      [conversationId],
    );
    expect(row.rows[0]).toEqual({ generation: String(second.generation), status: "open" });

    await withClient((client) => claimDraftWindow(client, conversationId, second.generation, dueAt));
    const takeoverAt = new Date();
    await pool.query(
      `UPDATE conversations
       SET state='PRELUATA_MANUAL', escalation_reason_code='manual_takeover',
           escalation_requested_at=$2, human_takeover_at=$2
       WHERE id=$1`,
      [conversationId, takeoverAt],
    );
    await withClient(async (client) => {
      await client.query("BEGIN");
      await expect(
        reopenDraftWindowForRetry(client, conversationId, second.generation),
      ).resolves.toBe(false);
      await client.query("COMMIT");
    });
    const takeoverWindow = await pool.query<{ status: string }>(
      "SELECT status FROM conversation_draft_windows WHERE conversation_id=$1",
      [conversationId],
    );
    expect(takeoverWindow.rows[0]?.status).toBe("generating");

    await pool.query("UPDATE conversations SET state='AI_ACTIVE' WHERE id=$1", [conversationId]);
    await withClient((client) => completeDraftWindow(client, conversationId, second.generation));
    await withClient(async (client) => {
      await client.query("BEGIN");
      await expect(
        reopenDraftWindowForRetry(client, conversationId, second.generation),
      ).resolves.toBe(false);
      await client.query("COMMIT");
    });
    const closedWindow = await pool.query<{ status: string }>(
      "SELECT status FROM conversation_draft_windows WHERE conversation_id=$1",
      [conversationId],
    );
    expect(closedWindow.rows[0]?.status).toBe("closed");
  });

  test("resets first-in-window time after a closed draft window reopens", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const firstAt = new Date("2026-11-03T10:00:00.000Z");
    const dueAt = new Date("2026-11-03T10:05:00.000Z");
    const first = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: firstAt,
        firstInboundAt: firstAt,
        dueAt,
      }),
    );
    await withClient((client) => claimDraftWindow(client, conversationId, first.generation, dueAt));
    await withClient((client) => completeDraftWindow(client, conversationId, first.generation));

    const reopenedAt = new Date("2026-11-03T11:00:00.000Z");
    const reopened = await withClient((client) =>
      scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inboundMessageId,
        latestInboundAt: reopenedAt,
        firstInboundAt: reopenedAt,
        dueAt: new Date("2026-11-03T11:05:00.000Z"),
      }),
    );
    const row = await pool.query<{ generation: string; first_inbound_at: Date }>(
      `SELECT generation::text, first_inbound_at
       FROM conversation_draft_windows WHERE conversation_id = $1`,
      [conversationId],
    );
    expect(reopened.generation).toBe(first.generation + 1);
    expect(row.rows[0]).toEqual({ generation: String(reopened.generation), first_inbound_at: reopenedAt });
  });

  test("appends sales-stage events while updating nullable current-stage fields", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    const before = await pool.query<{ sales_stage: string | null }>(
      "SELECT sales_stage FROM conversations WHERE id = $1",
      [conversationId],
    );
    expect(before.rows[0]?.sales_stage).toBeNull();

    const firstAt = new Date("2026-11-03T10:00:00.000Z");
    const secondAt = new Date("2026-11-03T10:01:00.000Z");
    await withClient(async (client) => {
      await client.query("BEGIN");
      await persistSalesStage(client, {
        conversationId,
        salesStage: "new_inquiry",
        sourceInboundMessageId: inboundMessageId,
        occurredAt: firstAt,
      });
      await persistSalesStage(client, {
        conversationId,
        salesStage: "qualified",
        sourceInboundMessageId: inboundMessageId,
        occurredAt: secondAt,
      });
      await client.query("COMMIT");
    });

    const current = await pool.query<{
      sales_stage: string;
      sales_stage_source_message_id: string;
      sales_stage_updated_at: Date;
    }>(
      `SELECT sales_stage, sales_stage_source_message_id, sales_stage_updated_at
       FROM conversations WHERE id = $1`,
      [conversationId],
    );
    const events = await pool.query<{ sales_stage: string; recorded_at: Date }>(
      `SELECT sales_stage, recorded_at
       FROM conversation_sales_stage_events
       WHERE conversation_id = $1 ORDER BY recorded_at, id`,
      [conversationId],
    );
    expect(current.rows[0]).toEqual({
      sales_stage: "qualified",
      sales_stage_source_message_id: inboundMessageId,
      sales_stage_updated_at: secondAt,
    });
    expect(events.rows).toEqual([
      { sales_stage: "new_inquiry", recorded_at: firstAt },
      { sales_stage: "qualified", recorded_at: secondAt },
    ]);
    const appendOnlyClient = await pool.connect();
    try {
      await appendOnlyClient.query("BEGIN");
      await expect(
        appendOnlyClient.query(
          `UPDATE conversation_sales_stage_events
           SET sales_stage = 'rewritten' WHERE conversation_id = $1`,
          [conversationId],
        ),
      ).rejects.toThrow(/append.only|immutable/i);
    } finally {
      await appendOnlyClient.query("ROLLBACK");
      appendOnlyClient.release();
    }
  });

  test("stores controlled operator handoffs without unsafe flag keys", async () => {
    const { conversationId, inboundMessageId } = await seedConversation();
    await withClient((client) =>
      recordOperatorHandoff(client, {
        conversationId,
        sourceInboundMessageId: inboundMessageId,
        reasonCode: "complaint",
        recommendedActionCode: "review_complaint",
        safeFlags: {
          urgent: true,
          hasAttachment: false,
          requiresOrderLookup: true,
          source: "deterministic_rule",
          language: "RO",
        },
      }),
    );

    const rows = await pool.query<{
      reason_code: string;
      recommended_action_code: string;
      safe_flags: Record<string, unknown>;
      status: string;
    }>(
      `SELECT reason_code, recommended_action_code, safe_flags, status
       FROM operator_handoffs WHERE conversation_id = $1`,
      [conversationId],
    );
    expect(rows.rows).toEqual([
      {
        reason_code: "complaint",
        recommended_action_code: "review_complaint",
        safe_flags: {
          urgent: true,
          hasAttachment: false,
          requiresOrderLookup: true,
          source: "deterministic_rule",
          language: "RO",
        },
        status: "open",
      },
    ]);

    const appendOnlyClient = await pool.connect();
    try {
      await appendOnlyClient.query("BEGIN");
      await expect(
        appendOnlyClient.query(
          `UPDATE operator_handoffs
           SET reason_code = 'medical' WHERE conversation_id = $1`,
          [conversationId],
        ),
      ).rejects.toThrow(/append.only|immutable/i);
    } finally {
      await appendOnlyClient.query("ROLLBACK");
      appendOnlyClient.release();
    }

    await expect(
      withClient((client) =>
        recordOperatorHandoff(client, {
          conversationId,
          reasonCode: "complaint",
          recommendedActionCode: "review_complaint",
          safeFlags: { note: "Ana +373 600 00000 SKU-123 raw message" } as never,
        }),
      ),
    ).rejects.toThrow(/safe|disallowed|flag/i);
    await expect(
      withClient((client) =>
        recordOperatorHandoff(client, {
          conversationId,
          reasonCode: "complaint",
          recommendedActionCode: "review_complaint",
          safeFlags: { details: ["text brut"] } as never,
        }),
      ),
    ).rejects.toThrow(/safe|plain|primitive|disallowed|flag/i);
    for (const safeFlags of [
      { urgent: "yes" },
      { requiresOrderLookup: 1 },
      { hasAttachment: ["true"] },
      { source: "free text" },
      { language: "EN" },
      { unknownFlag: true },
      { requiresProductIdentification: { value: true } },
    ]) {
      await expect(
        withClient((client) =>
          recordOperatorHandoff(client, {
            conversationId,
            reasonCode: "complaint",
            recommendedActionCode: "review_complaint",
            safeFlags: safeFlags as never,
          }),
        ),
      ).rejects.toThrow(/safe|plain|primitive|disallowed|flag|invalid/i);
    }
    await expect(
      withClient((client) =>
        recordOperatorHandoff(client, {
          conversationId,
          reasonCode: "not_a_controlled_reason" as never,
          recommendedActionCode: "review_complaint",
          safeFlags: {},
        }),
      ),
    ).rejects.toThrow(/reason|controlled|invalid/i);
  });

  test("database CHECK rejects free-text and array safe flags from direct SQL", async () => {
    const { conversationId } = await seedConversation();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const invalidFlagSets = [
        { note: "Ana +373 600 00000 SKU-123 raw message" },
        { details: ["text brut"] },
        { urgent: "yes" },
        { requiresOrderLookup: 1 },
        { hasAttachment: ["true"] },
        { source: "free text" },
        { language: "EN" },
        { unknownFlag: true },
        { requiresProductIdentification: { value: true } },
      ];
      for (const [index, safeFlags] of invalidFlagSets.entries()) {
        const savepoint = `invalid_safe_flag_${index}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        await expect(
          client.query(
            `INSERT INTO operator_handoffs
               (conversation_id, reason_code, recommended_action_code, safe_flags)
             VALUES ($1, 'unknown', 'inspect_conversation', $2::jsonb)`,
            [conversationId, JSON.stringify(safeFlags)],
          ),
        ).rejects.toThrow();
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
