import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { createOutboundService, createPostgresOutboundReplyStore } from "../../src/channels/sendpulse/outboundService.js";
import { createConversationControl } from "../../src/control/conversationControl.js";
import {
  publishRuntimeKnowledgeVersion,
  scheduleKnowledgeReplacementAttempt,
  suppressStaleReplyAndScheduleReplacement,
} from "../../src/control/knowledgeVersionGuard.js";
import { createEventRepository } from "../../src/db/eventRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import { createJobRepository } from "../../src/queue/jobRepository.js";
import { createSendReplyJobHandler } from "../../src/workers/sendReplyJob.js";
import { SendPulseHistoryClient } from "../../src/channels/sendpulse/historyClient.js";
import { createPreSendGuard } from "../../src/channels/sendpulse/preSendGuard.js";
import { createDashboardViews } from "../../src/dashboard/viewModels.js";

const CURRENT_TEST_VERSION = "a".repeat(64);

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);

beforeAll(async () => runMigrations(pool));
beforeEach(async () => {
  await pool.query(
    "TRUNCATE TABLE audit_log, inbound_events, jobs, outbound_replies, conversations, contacts CASCADE",
  );
  await pool.query("UPDATE runtime_switches SET enabled = false");
  await pool.query("UPDATE runtime_switches SET enabled = true WHERE key = 'AI_RASPUNDE'");
  await publishRuntimeKnowledgeVersion(pool, CURRENT_TEST_VERSION);
});
afterAll(async () => {
  await pool.query("UPDATE runtime_switches SET enabled = false");
  await pool.end();
});

test("publishing knowledge versions keeps one singleton row with the latest digest", async () => {
  const firstVersion = "a".repeat(64);
  const latestVersion = "b".repeat(64);
  await publishRuntimeKnowledgeVersion(pool, firstVersion);
  await publishRuntimeKnowledgeVersion(pool, latestVersion);

  const state = await pool.query<{ singleton_key: number; knowledge_version: string; count: string }>(
    `SELECT singleton_key, knowledge_version,
            (SELECT COUNT(*)::text FROM runtime_knowledge_state) AS count
     FROM runtime_knowledge_state`,
  );
  expect(state.rows).toEqual([
    { singleton_key: 1, knowledge_version: latestVersion, count: "1" },
  ]);
});

test("publishing rejects a digest that is not lowercase SHA-256 hex", async () => {
  await expect(publishRuntimeKnowledgeVersion(pool, "NOT-A-DIGEST")).rejects.toThrow(
    /knowledge version/i,
  );
});

test("an obsolete B attempt is reactivated exactly once after a B-to-C-to-B rollback", async () => {
  const seeded = await seedConversation();
  await linkReviewedInbound(seeded);
  const inbound = await pool.query<{ id: string }>(
    `SELECT id FROM messages WHERE conversation_id=$1 AND direction='inbound'
     ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT 1`,
    [seeded.conversationId],
  );
  const inboundMessageId = inbound.rows[0]!.id;
  const versionB = "b".repeat(64);
  const versionC = "c".repeat(64);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await expect(scheduleKnowledgeReplacementAttempt(client, {
      conversationId: seeded.conversationId,
      inboundMessageId,
      knowledgeVersion: versionB,
      now: new Date("2026-11-04T08:00:00.000Z"),
    })).resolves.toMatchObject({ inserted: true, generation: 1 });
    await expect(scheduleKnowledgeReplacementAttempt(client, {
      conversationId: seeded.conversationId,
      inboundMessageId,
      knowledgeVersion: versionC,
      now: new Date("2026-11-04T08:00:01.000Z"),
    })).resolves.toMatchObject({ inserted: true, generation: 2 });
    await expect(scheduleKnowledgeReplacementAttempt(client, {
      conversationId: seeded.conversationId,
      inboundMessageId,
      knowledgeVersion: versionB,
      now: new Date("2026-11-04T08:00:02.000Z"),
    })).resolves.toMatchObject({ inserted: true, generation: 3 });
    await expect(scheduleKnowledgeReplacementAttempt(client, {
      conversationId: seeded.conversationId,
      inboundMessageId,
      knowledgeVersion: versionB,
      now: new Date("2026-11-04T08:00:03.000Z"),
    })).resolves.toMatchObject({ inserted: false, generation: 3 });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  const attempts = await pool.query<{ knowledge_version: string; generation: string; status: string }>(
    `SELECT knowledge_version, generation::text, status
     FROM knowledge_replacement_attempts WHERE conversation_id=$1 ORDER BY knowledge_version`,
    [seeded.conversationId],
  );
  expect(attempts.rows).toEqual([
    { knowledge_version: versionB, generation: "3", status: "scheduled" },
    { knowledge_version: versionC, generation: "2", status: "obsolete" },
  ]);
  const jobs = await pool.query<{ generations: number[] }>(
    `SELECT array_agg((payload->>'generation')::int ORDER BY (payload->>'generation')::int) AS generations
     FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'
       AND payload->>'conversationId'=$1`,
    [seeded.conversationId],
  );
  expect(jobs.rows[0]?.generations).toEqual([1, 2, 3]);
});

test("approval with AI_RASPUNDE off is refused and the reply can be approved later", async () => {
  const seeded = await seedConversation();
  const control = createConversationControl(pool);
  await pool.query("UPDATE runtime_switches SET enabled = false WHERE key = 'AI_RASPUNDE'");

  await expect(control.approveReply(seeded.replyId, "Text", "owner")).resolves.toBe("ai_off");
  const reply = await pool.query(
    "SELECT status, approved_at FROM outbound_replies WHERE id = $1",
    [seeded.replyId],
  );
  expect(reply.rows[0]).toEqual({ status: "pending", approved_at: null });
  const jobs = await pool.query("SELECT count(*)::int AS count FROM jobs WHERE job_type = 'SEND_REPLY'");
  expect(jobs.rows[0].count).toBe(0);

  await pool.query("UPDATE runtime_switches SET enabled = true WHERE key = 'AI_RASPUNDE'");
  await expect(control.approveReply(seeded.replyId, "Text", "owner")).resolves.toBe("queued");
});

async function seedConversation(): Promise<{ conversationId: string; replyId: string }> {
  const contact = await pool.query<{ id: string }>(
    `INSERT INTO contacts (display_name, phone)
     VALUES ('Ana Popescu', '+37369123456') RETURNING id`,
  );
  const conversation = await pool.query<{ id: string }>(
    `INSERT INTO conversations (contact_id)
     VALUES ($1) RETURNING id`,
    [contact.rows[0]!.id],
  );
  const reply = await pool.query<{ id: string }>(
    `INSERT INTO outbound_replies
       (conversation_id, recipient_id, body, effect_key, knowledge_version, channel)
     VALUES ($1, 'sp-ana', 'Textul original', $2, $3, 'legacy') RETURNING id`,
    [conversation.rows[0]!.id, `reply-${crypto.randomUUID()}`, CURRENT_TEST_VERSION],
  );
  return { conversationId: conversation.rows[0]!.id, replyId: reply.rows[0]!.id };
}

async function linkReviewedInbound(seeded: { conversationId: string; replyId: string }) {
  const occurredAt = new Date();
  const providerMessageId = `synthetic-${crypto.randomUUID()}`;
  const message = await pool.query<{ id: string }>(
    `INSERT INTO messages (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
     VALUES ($1, 'inbound', 'sendpulse', 'legacy', $2, 'Salut', $3) RETURNING id`,
    [seeded.conversationId, providerMessageId, occurredAt],
  );
  const review = await pool.query<{ id: string }>(
    `INSERT INTO shadow_reviews
       (conversation_id, inbound_message_id, model, prompt_version, proposed_reply,
        decision, source_ids, safety_decision, order_draft, input_tokens, output_tokens,
        total_tokens, hard_failure)
     VALUES ($1, $2, 'synthetic', 'synthetic', 'Textul original', '{}', '["catalog:synthetic:1"]', '{}', '{}', 0, 0, 0, false)
     RETURNING id`,
    [seeded.conversationId, message.rows[0]!.id],
  );
  await pool.query("UPDATE outbound_replies SET effect_key = $2 WHERE id = $1", [
    seeded.replyId, `shadow-review-reply:${review.rows[0]!.id}`,
  ]);
  await pool.query("UPDATE runtime_switches SET enabled = true WHERE key = 'AI_RASPUNDE'");
  return { occurredAt, providerMessageId };
}

async function runStaleReplyGuard(
  replyId: string,
  currentVersion: string,
  now = new Date(),
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await suppressStaleReplyAndScheduleReplacement(client, {
      replyId,
      currentVersion,
      now,
    });
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

describe("conversation control", () => {
  test("approval suppresses a stale draft and queues only one replacement", async () => {
    const seeded = await seedConversation();
    await linkReviewedInbound(seeded);
    const staleVersion = "f".repeat(64);
    const privateBody = "PRIVATE_REPLY_BODY_456";
    await pool.query(
      "UPDATE outbound_replies SET body=$2, knowledge_version=$3 WHERE id=$1",
      [seeded.replyId, privateBody, staleVersion],
    );

    await expect(
      createConversationControl(pool).approveReply(seeded.replyId, "Text nou", "owner"),
    ).resolves.toBe("knowledge_changed");

    const reply = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM outbound_replies WHERE id=$1",
      [seeded.replyId],
    );
    expect(reply.rows[0]).toEqual({
      status: "suppressed",
      last_error_code: "knowledge_changed",
    });
    const jobs = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM jobs WHERE job_type='SEND_REPLY'",
    );
    expect(jobs.rows[0]?.count).toBe(0);
    const replacement = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM jobs
       WHERE job_type='GENERATE_SHADOW_REVIEW'
         AND effect_key LIKE 'generate-shadow-review:' || $1 || ':%'`,
      [seeded.conversationId],
    );
    expect(replacement.rows[0]?.count).toBe(1);
    const audit = await pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_log WHERE action='reply_knowledge_changed'
       AND entity_id=$1`,
      [seeded.replyId],
    );
    expect(audit.rows).toEqual([{
      details: {
        replyId: seeded.replyId,
        oldVersion: staleVersion,
        newVersion: CURRENT_TEST_VERSION,
      },
    }]);
    expect(JSON.stringify(audit.rows)).not.toContain(privateBody);
    expect(JSON.stringify(audit.rows)).not.toContain("+37369123456");
  });

  test("knowledge changes after approval before outbound claim and the provider receives no stale body", async () => {
    const seeded = await seedConversation();
    await linkReviewedInbound(seeded);
    const control = createConversationControl(pool);
    await expect(control.approveReply(seeded.replyId, "Text aprobat", "owner"))
      .resolves.toBe("queued");
    const nextVersion = "b".repeat(64);
    await publishRuntimeKnowledgeVersion(pool, nextVersion);
    const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const outbound = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText },
      contextGuard: async () => ({ allowed: true }),
    });

    await expect(outbound.sendPreparedReply(seeded.replyId)).resolves.toBe("suppressed");

    expect(sendText).not.toHaveBeenCalled();
    const reply = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM outbound_replies WHERE id=$1",
      [seeded.replyId],
    );
    expect(reply.rows[0]).toEqual({ status: "suppressed", last_error_code: "knowledge_changed" });
    const replacement = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM jobs
       WHERE job_type='GENERATE_SHADOW_REVIEW'
         AND effect_key LIKE 'generate-shadow-review:' || $1 || ':%'`,
      [seeded.conversationId],
    );
    expect(replacement.rows[0]?.count).toBe(1);
  }, 30_000);

  test("missing singleton knowledge state fails closed for approval and outbound send", async () => {
    const seeded = await seedConversation();
    await linkReviewedInbound(seeded);
    await pool.query("DELETE FROM runtime_knowledge_state WHERE singleton_key=1");
    try {
      await expect(
        createConversationControl(pool).approveReply(seeded.replyId, "Text aprobat", "owner"),
      ).resolves.toBe("knowledge_unavailable");
      const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
      const outbound = createOutboundService({
        aiResponds: true,
        sendMode: "live",
        store: createPostgresOutboundReplyStore(pool),
        client: { sendText },
        contextGuard: async () => ({ allowed: true }),
      });
      await expect(outbound.sendPreparedReply(seeded.replyId)).resolves.toBe("suppressed");
      expect(sendText).not.toHaveBeenCalled();
      const state = await pool.query<{ status: string; approved_at: Date | null }>(
        "SELECT status, approved_at FROM outbound_replies WHERE id=$1",
        [seeded.replyId],
      );
      expect(state.rows[0]).toEqual({ status: "pending", approved_at: null });
      const queued = await pool.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM jobs WHERE job_type='SEND_REPLY'",
      );
      expect(queued.rows[0]?.count).toBe(0);
    } finally {
      await publishRuntimeKnowledgeVersion(pool, CURRENT_TEST_VERSION);
    }
  });

  test("a legacy-default reply is not claimable with a published knowledge version", async () => {
    const seeded = await seedConversation();
    await linkReviewedInbound(seeded);
    const legacy = await pool.query<{ id: string; knowledge_version: string }>(
      `INSERT INTO outbound_replies (conversation_id, recipient_id, body, effect_key, channel)
       VALUES ($1, 'sp-ana', 'Răspuns legacy', $2, 'legacy')
       RETURNING id, knowledge_version`,
      [seeded.conversationId, `legacy-${crypto.randomUUID()}`],
    );
    expect(legacy.rows[0]?.knowledge_version).toBe("legacy");

    const claim = await createPostgresOutboundReplyStore(pool).claimReply(legacy.rows[0]!.id, false);

    expect(claim).toEqual({ status: "blocked" });
    const reply = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM outbound_replies WHERE id=$1",
      [legacy.rows[0]!.id],
    );
    expect(reply.rows[0]).toEqual({ status: "suppressed", last_error_code: "knowledge_changed" });
  });

  test("a stale reply in a non-AI_ACTIVE conversation is suppressed without replacement", async () => {
    const seeded = await seedConversation();
    await linkReviewedInbound(seeded);
    await pool.query(
      `UPDATE conversations
       SET state='NEEDS_OPERATOR', escalation_reason_code='context_has_attachments',
           escalation_requested_at=now()
       WHERE id=$1`,
      [seeded.conversationId],
    );
    await pool.query(
      "UPDATE outbound_replies SET knowledge_version=$2 WHERE id=$1",
      [seeded.replyId, "f".repeat(64)],
    );

    await expect(
      createConversationControl(pool).approveReply(seeded.replyId, "Text nou", "owner"),
    ).resolves.toBe("knowledge_changed");

    const state = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM outbound_replies WHERE id=$1",
      [seeded.replyId],
    );
    expect(state.rows[0]).toEqual({ status: "suppressed", last_error_code: "knowledge_changed" });
    const scheduled = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'",
    );
    expect(scheduled.rows[0]?.count).toBe(0);
  });

  test("concurrent stale checks schedule one immediate replacement for the latest inbound", async () => {
    const seeded = await seedConversation();
    const currentVersion = "d".repeat(64);
    const staleVersion = "e".repeat(64);
    await publishRuntimeKnowledgeVersion(pool, currentVersion);
    await linkReviewedInbound(seeded);
    await pool.query("UPDATE outbound_replies SET knowledge_version=$2 WHERE id=$1", [
      seeded.replyId,
      staleVersion,
    ]);
    const secondReply = await pool.query<{ id: string }>(
      `INSERT INTO outbound_replies
         (conversation_id, recipient_id, body, effect_key, knowledge_version, channel)
       VALUES ($1, 'sp-ana', 'Alt text vechi', $2, $3, 'legacy') RETURNING id`,
      [seeded.conversationId, `stale-${crypto.randomUUID()}`, staleVersion],
    );
    const secondReplyId = secondReply.rows[0]!.id;
    const now = new Date();

    const results = await Promise.all([
      runStaleReplyGuard(seeded.replyId, currentVersion, now),
      runStaleReplyGuard(secondReplyId, currentVersion, now),
      runStaleReplyGuard(seeded.replyId, currentVersion, now),
    ]);

    expect(results.filter((result) => result === "suppressed")).toHaveLength(2);
    expect(results.filter((result) => result === "already_suppressed")).toHaveLength(1);
    const state = await pool.query<{ status: string; last_error_code: string }>(
      `SELECT status, last_error_code FROM outbound_replies
       WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[seeded.replyId, secondReplyId]],
    );
    expect(state.rows).toEqual([
      { status: "suppressed", last_error_code: "knowledge_changed" },
      { status: "suppressed", last_error_code: "knowledge_changed" },
    ]);
    const scheduled = await pool.query<{
      generation: string;
      status: string;
      latest_inbound_message_id: string;
      due_at: Date;
      job_count: number;
      effect_key: string;
      next_attempt_at: Date;
    }>(
      `SELECT draft_window.generation::text, draft_window.status,
              draft_window.latest_inbound_message_id, draft_window.due_at,
              COUNT(job.id)::int AS job_count, MIN(job.effect_key) AS effect_key,
              MIN(job.next_attempt_at) AS next_attempt_at
       FROM conversation_draft_windows AS draft_window
       LEFT JOIN jobs AS job
         ON job.effect_key = 'generate-shadow-review:' || draft_window.conversation_id::text || ':' || draft_window.generation::text
       WHERE draft_window.conversation_id = $1
       GROUP BY draft_window.generation, draft_window.status,
                draft_window.latest_inbound_message_id, draft_window.due_at`,
      [seeded.conversationId],
    );
    expect(scheduled.rows).toHaveLength(1);
    expect(scheduled.rows[0]).toMatchObject({
      generation: "1",
      status: "open",
      job_count: 1,
      effect_key: `generate-shadow-review:${seeded.conversationId}:1`,
    });
    expect(scheduled.rows[0]!.due_at.getTime()).toBe(now.getTime());
    expect(scheduled.rows[0]!.next_attempt_at.getTime()).toBe(now.getTime());
    const latestInbound = await pool.query<{ id: string }>(
      `SELECT id FROM messages WHERE conversation_id=$1 AND direction='inbound'
       ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT 1`,
      [seeded.conversationId],
    );
    expect(scheduled.rows[0]?.latest_inbound_message_id).toBe(latestInbound.rows[0]?.id);
  });

  test("replacement identity prevents a second stale reply from multiplying a closed version attempt", async () => {
    const seeded = await seedConversation();
    await linkReviewedInbound(seeded);
    const inboundMessageId = (await pool.query<{ id: string }>(
      `SELECT id FROM messages WHERE conversation_id=$1 AND direction='inbound'
       ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT 1`,
      [seeded.conversationId],
    )).rows[0]!.id;
    const oldVersion = "f".repeat(64);
    const replacementVersion = "b".repeat(64);
    await pool.query("UPDATE outbound_replies SET knowledge_version=$2 WHERE id=$1", [
      seeded.replyId,
      oldVersion,
    ]);
    const secondReply = await pool.query<{ id: string }>(
      `INSERT INTO outbound_replies
         (conversation_id, recipient_id, body, effect_key, knowledge_version, channel)
       VALUES ($1, 'sp-ana', 'Alt text vechi', $2, $3, 'legacy') RETURNING id`,
      [seeded.conversationId, `second-stale-${crypto.randomUUID()}`, oldVersion],
    );
    await publishRuntimeKnowledgeVersion(pool, replacementVersion);

    await runStaleReplyGuard(seeded.replyId, replacementVersion);

    const firstAttempt = await pool.query<{
      inbound_message_id: string;
      knowledge_version: string;
      generation: string;
      status: string;
    }>(
      `SELECT inbound_message_id, knowledge_version, generation::text, status
       FROM knowledge_replacement_attempts WHERE conversation_id=$1`,
      [seeded.conversationId],
    );
    expect(firstAttempt.rows).toEqual([{
      inbound_message_id: inboundMessageId,
      knowledge_version: replacementVersion,
      generation: "1",
      status: "scheduled",
    }]);
    const replacementJob = await pool.query<{ payload: Record<string, unknown>; effect_key: string }>(
      `SELECT payload, effect_key FROM jobs
       WHERE job_type='GENERATE_SHADOW_REVIEW' AND effect_key=$1`,
      [`generate-shadow-review:${seeded.conversationId}:1`],
    );
    expect(replacementJob.rows[0]).toMatchObject({
      payload: {
        conversationId: seeded.conversationId,
        generation: 1,
        replacementKnowledgeVersion: replacementVersion,
      },
      effect_key: `generate-shadow-review:${seeded.conversationId}:1`,
    });

    await pool.query(
      `UPDATE conversation_draft_windows SET status='closed' WHERE conversation_id=$1`,
      [seeded.conversationId],
    );
    await pool.query(
      `UPDATE knowledge_replacement_attempts
       SET status='completed', completed_at=now(), updated_at=now()
       WHERE conversation_id=$1 AND inbound_message_id=$2 AND knowledge_version=$3`,
      [seeded.conversationId, inboundMessageId, replacementVersion],
    );
    await runStaleReplyGuard(secondReply.rows[0]!.id, replacementVersion);

    const durableAttempt = await pool.query<{
      generation: string;
      status: string;
    }>(
      `SELECT generation::text, status FROM knowledge_replacement_attempts
       WHERE conversation_id=$1 AND knowledge_version=$2`,
      [seeded.conversationId, replacementVersion],
    );
    const jobs = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM jobs
       WHERE job_type='GENERATE_SHADOW_REVIEW'
         AND effect_key LIKE 'generate-shadow-review:' || $1 || ':%'`,
      [seeded.conversationId],
    );
    expect(durableAttempt.rows).toEqual([{ generation: "1", status: "completed" }]);
    expect(jobs.rows[0]?.count).toBe(1);
  });

  test("dashboard, approval, and outbound claim repetitions keep one replacement attempt", async () => {
    const seeded = await seedConversation();
    await linkReviewedInbound(seeded);
    const staleBody = "PRIVATE_STALE_BODY_FOR_LIFECYCLE_TEST";
    await pool.query(
      "UPDATE outbound_replies SET body=$2, knowledge_version=$3 WHERE id=$1",
      [seeded.replyId, staleBody, "f".repeat(64)],
    );
    const views = createDashboardViews(pool, {
      providerStatus: async () => "test",
      openAiCost: async () => "0 USD",
      sendPulseUtilization: async () => "0%",
      backupAge: async () => "test",
    });

    const firstDashboard = await views.listPendingReplyViews();
    await expect(
      createConversationControl(pool).approveReply(seeded.replyId, "Text nou", "owner"),
    ).resolves.toBe("suppressed");
    const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const outbound = createOutboundService({
      aiResponds: true,
      sendMode: "live",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText },
      contextGuard: async () => ({ allowed: true }),
    });
    await expect(outbound.sendPreparedReply(seeded.replyId)).resolves.toBe("suppressed");
    const secondDashboard = await views.listPendingReplyViews();

    expect(firstDashboard).toEqual([]);
    expect(secondDashboard).toEqual([]);
    expect(sendText).not.toHaveBeenCalled();
    const attempt = await pool.query<{ window_count: number; job_count: number }>(
      `SELECT COUNT(DISTINCT draft_window.generation)::int AS window_count,
              COUNT(DISTINCT job.id)::int AS job_count
       FROM conversation_draft_windows AS draft_window
       LEFT JOIN jobs AS job
         ON job.effect_key = 'generate-shadow-review:' || draft_window.conversation_id::text || ':' || draft_window.generation::text
       WHERE draft_window.conversation_id = $1`,
      [seeded.conversationId],
    );
    expect(attempt.rows[0]).toEqual({ window_count: 1, job_count: 1 });
    const auditCount = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM audit_log
       WHERE action='reply_knowledge_changed' AND entity_id=$1`,
      [seeded.replyId],
    );
    expect(auditCount.rows[0]?.count).toBe(1);
  });

  test.each(["fresh", "new_text", "image", "history_error"] as const)(
    "full approval path checks provider context before send: %s", async (scenario) => {
      const seeded = await seedConversation();
      const anchor = await linkReviewedInbound(seeded);
      await createConversationControl(pool).approveReply(seeded.replyId, "Text aprobat", "owner");
      const anchorMessage = {
        id: "synthetic-anchor", direction: 1, created_at: anchor.occurredAt.toISOString(),
        data: { mid: anchor.providerMessageId, text: "Salut", attachments: [] },
      };
      const messages = scenario === "new_text" || scenario === "image"
        ? [{
            id: "synthetic-new", direction: 1,
            created_at: new Date(anchor.occurredAt.getTime() + 1).toISOString(),
            data: { mid: "synthetic-new", text: scenario === "image" ? null : "Alt mesaj",
              attachments: scenario === "image" ? [{ type: "image" }] : [] },
          }, anchorMessage]
        : [anchorMessage];
      const reader = new SendPulseHistoryClient("synthetic-test", {
        fetchImpl: async () => scenario === "history_error"
          ? new Response("unavailable", { status: 503 })
          : new Response(JSON.stringify({ success: true, data: messages })),
      });
      const sendText = vi.fn(async () => ({ providerMessageId: "synthetic-delivery" }));
      const outbound = createOutboundService({
        aiResponds: true, sendMode: "approval",
        store: createPostgresOutboundReplyStore(pool), client: { sendText },
        contextGuard: createPreSendGuard(reader, () => new Date(), ["catalog:synthetic:1"]),
      });
      await expect(outbound.sendPreparedReply(seeded.replyId)).resolves.toBe(
        scenario === "fresh" ? "sent" : "suppressed",
      );
      expect(sendText).toHaveBeenCalledTimes(scenario === "fresh" ? 1 : 0);
      const state = await pool.query(
        `SELECT r.status, r.last_error_code, c.state, c.escalation_reason_code,
                c.escalation_requested_at, c.human_takeover_at
         FROM outbound_replies r
         JOIN conversations c ON c.id = r.conversation_id WHERE r.id = $1`, [seeded.replyId],
      );
      if (scenario === "fresh") {
        expect(state.rows[0]).toMatchObject({
          status: "sent",
          last_error_code: null,
          state: "AI_ACTIVE",
          escalation_reason_code: null,
          escalation_requested_at: null,
          human_takeover_at: null,
        });
      } else {
        const reason = scenario === "image" ? "context_has_attachments"
          : scenario === "new_text" ? "context_changed" : "context_history_unavailable";
        expect(state.rows[0]).toMatchObject(scenario === "new_text" ? {
          status: "suppressed",
          state: "AI_ACTIVE",
          last_error_code: reason,
          escalation_reason_code: null,
          escalation_requested_at: null,
          human_takeover_at: null,
        } : {
          status: "suppressed",
          state: "NEEDS_OPERATOR",
          last_error_code: reason,
          escalation_reason_code: reason,
          human_takeover_at: null,
        });
        if (scenario !== "new_text") {
          expect(state.rows[0]?.escalation_requested_at).toBeInstanceOf(Date);
        }
      }
    },
  );

  test("takeover suppresses queued reply and resume restores AI state", async () => {
    const seeded = await seedConversation();
    const control = createConversationControl(pool);

    const startedAt = new Date();
    await control.takeover(seeded.conversationId, "owner");
    const finishedAt = new Date();
    const during = await pool.query<{
      state: string;
      status: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT conversations.state, outbound_replies.status,
              conversations.escalation_reason_code,
              conversations.escalation_requested_at,
              conversations.human_takeover_at
       FROM conversations JOIN outbound_replies
         ON outbound_replies.conversation_id = conversations.id
       WHERE conversations.id = $1`,
      [seeded.conversationId],
    );
    expect(during.rows[0]).toMatchObject({
      state: "PRELUATA_MANUAL",
      status: "suppressed",
      escalation_reason_code: "manual_takeover",
    });
    expect(during.rows[0]?.escalation_requested_at).toEqual(
      during.rows[0]?.human_takeover_at,
    );
    expect(during.rows[0]!.human_takeover_at.getTime()).toBeGreaterThanOrEqual(
      startedAt.getTime(),
    );
    expect(during.rows[0]!.human_takeover_at.getTime()).toBeLessThanOrEqual(
      finishedAt.getTime(),
    );

    await control.resume(seeded.conversationId, "owner");
    await expect(
      pool.query(
        `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
         FROM conversations WHERE id = $1`,
        [seeded.conversationId],
      ),
    ).resolves.toMatchObject({
      rows: [{
        state: "AI_ACTIVE",
        escalation_reason_code: "manual_takeover",
        escalation_requested_at: during.rows[0]?.escalation_requested_at,
        human_takeover_at: during.rows[0]?.human_takeover_at,
      }],
    });
  });

  test("a repeated dashboard takeover preserves the first takeover timestamp", async () => {
    const seeded = await seedConversation();
    const control = createConversationControl(pool);
    await control.takeover(seeded.conversationId, "owner");
    const first = await pool.query<{
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [seeded.conversationId],
    );
    await pool.query("SELECT pg_sleep(0.01)");

    await control.takeover(seeded.conversationId, "owner");

    const repeated = await pool.query<{
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [seeded.conversationId],
    );
    expect(repeated.rows[0]).toEqual(first.rows[0]);
  });

  test("a dashboard takeover after resume starts a fresh cycle", async () => {
    const seeded = await seedConversation();
    const control = createConversationControl(pool);
    await control.takeover(seeded.conversationId, "owner");
    const first = await pool.query<{ escalation_requested_at: Date }>(
      "SELECT escalation_requested_at FROM conversations WHERE id = $1",
      [seeded.conversationId],
    );
    await control.resume(seeded.conversationId, "owner");
    const startedAt = new Date();

    await control.takeover(seeded.conversationId, "owner");
    const finishedAt = new Date();
    const repeated = await pool.query<{
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [seeded.conversationId],
    );
    expect(repeated.rows[0]?.state).toBe("PRELUATA_MANUAL");
    expect(repeated.rows[0]?.escalation_reason_code).toBe("manual_takeover");
    expect(repeated.rows[0]?.escalation_requested_at).toEqual(
      repeated.rows[0]?.human_takeover_at,
    );
    expect(repeated.rows[0]!.escalation_requested_at.getTime()).toBeGreaterThan(
      first.rows[0]!.escalation_requested_at.getTime(),
    );
    expect(repeated.rows[0]!.human_takeover_at.getTime()).toBeGreaterThanOrEqual(
      startedAt.getTime(),
    );
    expect(repeated.rows[0]!.human_takeover_at.getTime()).toBeLessThanOrEqual(
      finishedAt.getTime(),
    );
  });

  test("manual takeover preserves an existing escalation reason and request time", async () => {
    const seeded = await seedConversation();
    const requestedAt = new Date("2026-10-15T09:00:00.000Z");
    await pool.query(
      `UPDATE conversations
       SET state = 'NEEDS_OPERATOR', escalation_reason_code = 'context_has_attachments',
           escalation_requested_at = $2
       WHERE id = $1`,
      [seeded.conversationId, requestedAt],
    );
    const control = createConversationControl(pool);
    const startedAt = new Date();
    await control.takeover(seeded.conversationId, "owner");
    const finishedAt = new Date();

    const conversation = await pool.query<{
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [seeded.conversationId],
    );
    expect(conversation.rows[0]).toMatchObject({
      state: "PRELUATA_MANUAL",
      escalation_reason_code: "context_has_attachments",
      escalation_requested_at: requestedAt,
    });
    expect(conversation.rows[0]!.human_takeover_at.getTime()).toBeGreaterThanOrEqual(
      startedAt.getTime(),
    );
    expect(conversation.rows[0]!.human_takeover_at.getTime()).toBeLessThanOrEqual(
      finishedAt.getTime(),
    );
    expect(conversation.rows[0]!.human_takeover_at.getTime()).toBeGreaterThanOrEqual(
      conversation.rows[0]!.escalation_requested_at.getTime(),
    );
  });

  test("edited approval keeps original reply and stores editor plus hash", async () => {
    const seeded = await seedConversation();
    const control = createConversationControl(pool);

    await expect(
      control.approveReply(seeded.replyId, "Text corectat", "owner"),
    ).resolves.toBe("queued");

    const reply = await pool.query<{ body: string; approved_body: string; status: string }>(
      "SELECT body, approved_body, status FROM outbound_replies WHERE id = $1",
      [seeded.replyId],
    );
    expect(reply.rows[0]).toEqual({
      body: "Textul original",
      approved_body: "Text corectat",
      status: "approved",
    });
    const approval = await pool.query<{
      actor_id: string;
      original_body_hash: string;
      edited_body: string;
    }>("SELECT actor_id, original_body_hash, edited_body FROM reply_approvals");
    expect(approval.rows[0]?.actor_id).toBe("owner");
    expect(approval.rows[0]?.edited_body).toBe("Text corectat");
    expect(approval.rows[0]?.original_body_hash).toMatch(/^[a-f0-9]{64}$/);

    const sendJobs = await pool.query<{ job_type: string; payload: { replyId: string } }>(
      "SELECT job_type, payload FROM jobs WHERE effect_key = $1",
      [`send-reply:${seeded.replyId}`],
    );
    expect(sendJobs.rows).toEqual([
      { job_type: "SEND_REPLY", payload: { replyId: seeded.replyId } },
    ]);
  });

  test("reply switch off still accepts inbound events", async () => {
    const repository = createEventRepository(pool);
    await expect(
      repository.ingestEvent({
        provider: "sendpulse",
        providerEventId: `inbound-${crypto.randomUUID()}`,
        eventType: "message.received",
        occurredAt: new Date(),
        payload: { text: "Bună" },
      }),
    ).resolves.toBe("accepted");
  });

  test("approved reply is delivered once through the queued approval-live path", async () => {
    const seeded = await seedConversation();
    const anchor = await linkReviewedInbound(seeded);
    await createConversationControl(pool).approveReply(
      seeded.replyId,
      "Text aprobat",
      "owner",
    );
    const repository = createJobRepository(pool);
    const sendJob = await repository.claimNextJob("approval-live-test", new Date(), 60);
    expect(sendJob?.jobType).toBe("SEND_REPLY");
    if (sendJob === null) return;

    const sendText = vi.fn(async () => ({ providerMessageId: "provider-receipt-1" }));
    const handler = createSendReplyJobHandler(
      createOutboundService({
        aiResponds: true,
        sendMode: "approval",
        store: createPostgresOutboundReplyStore(pool),
        client: { sendText },
        contextGuard: async (reply) => {
          expect(reply.contextAnchor).toEqual({ ...anchor, text: "Salut" });
          return { allowed: true };
        },
      }),
    );
    await handler(sendJob);
    await handler(sendJob);

    expect(sendText).toHaveBeenCalledOnce();
    const reply = await pool.query<{ status: string; provider_message_id: string }>(
      "SELECT status, provider_message_id FROM outbound_replies WHERE id = $1",
      [seeded.replyId],
    );
    expect(reply.rows[0]).toEqual({
      status: "sent",
      provider_message_id: "provider-receipt-1",
    });
  });

  test("approved reply remains eligible after a transient provider failure", async () => {
    const seeded = await seedConversation();
    await linkReviewedInbound(seeded);
    await createConversationControl(pool).approveReply(
      seeded.replyId,
      "Text aprobat",
      "owner",
    );
    const repository = createJobRepository(pool);
    const sendJob = await repository.claimNextJob("approval-retry-test", new Date(), 60);
    expect(sendJob?.jobType).toBe("SEND_REPLY");
    if (sendJob === null) return;

    const sendText = vi
      .fn()
      .mockRejectedValueOnce(new Error("provider unavailable"))
      .mockResolvedValueOnce({ providerMessageId: "provider-receipt-after-retry" });
    const handler = createSendReplyJobHandler(
      createOutboundService({
        aiResponds: true,
        sendMode: "approval",
        store: createPostgresOutboundReplyStore(pool),
        client: { sendText },
        contextGuard: async () => ({ allowed: true }),
      }),
    );

    await expect(handler(sendJob)).rejects.toThrow("SendPulse reply requires retry");
    await expect(handler(sendJob)).resolves.toBe(`send-reply:sent:${seeded.replyId}`);

    expect(sendText).toHaveBeenCalledTimes(2);
    const reply = await pool.query<{
      status: string;
      provider_message_id: string;
    }>(
      "SELECT status, provider_message_id FROM outbound_replies WHERE id = $1",
      [seeded.replyId],
    );
    expect(reply.rows[0]).toEqual({
      status: "sent",
      provider_message_id: "provider-receipt-after-retry",
    });
  });

  test("context block suppresses the reply, hands off, and audits only a safe reason", async () => {
    const seeded = await seedConversation();
    await linkReviewedInbound(seeded);
    await createConversationControl(pool).approveReply(seeded.replyId, "Text aprobat", "owner");
    const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const outbound = createOutboundService({
      aiResponds: true, sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool), client: { sendText },
      contextGuard: async () => ({ allowed: false, reason: "context_has_attachments" }),
    });
    await expect(outbound.sendPreparedReply(seeded.replyId)).resolves.toBe("suppressed");
    expect(sendText).not.toHaveBeenCalled();
    const state = await pool.query(
      `SELECT r.status, r.last_error_code, c.state, c.escalation_reason_code,
              c.escalation_requested_at, c.human_takeover_at
       FROM outbound_replies r
       JOIN conversations c ON c.id = r.conversation_id WHERE r.id = $1`, [seeded.replyId],
    );
    expect(state.rows[0]).toEqual({
      status: "suppressed", last_error_code: "context_has_attachments", state: "NEEDS_OPERATOR",
      escalation_reason_code: "context_has_attachments",
      escalation_requested_at: expect.any(Date),
      human_takeover_at: null,
    });
    const audit = await pool.query("SELECT details FROM audit_log WHERE action = 'reply_context_blocked'");
    expect(audit.rows).toEqual([{ details: { reason: "context_has_attachments" } }]);
    await expect(outbound.sendPreparedReply(seeded.replyId)).resolves.toBe("suppressed");
    expect(sendText).not.toHaveBeenCalled();
  });

  test.each(["new_inbound", "switch_off", "manual_takeover"] as const)(
    "does not send if %s occurs while provider history is checked", async (change) => {
      const seeded = await seedConversation();
      const anchor = await linkReviewedInbound(seeded);
      const control = createConversationControl(pool);
      await control.approveReply(seeded.replyId, "Text aprobat", "owner");
      const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
      const outbound = createOutboundService({
        aiResponds: true, sendMode: "approval",
        store: createPostgresOutboundReplyStore(pool), client: { sendText },
        contextGuard: async () => {
          if (change === "new_inbound") {
            await pool.query(
              `INSERT INTO messages (conversation_id, direction, provider, channel, body, occurred_at)
               VALUES ($1, 'inbound', 'sendpulse', 'legacy', 'Alt mesaj', $2)`,
              [seeded.conversationId, new Date(anchor.occurredAt.getTime() + 1_000)],
            );
          } else if (change === "switch_off") {
            await pool.query("UPDATE runtime_switches SET enabled = false WHERE key = 'AI_RASPUNDE'");
          } else {
            await control.takeover(seeded.conversationId, "owner");
          }
          return { allowed: true };
        },
      });
      await expect(outbound.sendPreparedReply(seeded.replyId)).resolves.toBe("suppressed");
      expect(sendText).not.toHaveBeenCalled();
      const result = await pool.query(
        `SELECT r.status, r.last_error_code, c.state,
                c.escalation_reason_code, c.escalation_requested_at
         FROM outbound_replies r
         JOIN conversations c ON c.id = r.conversation_id WHERE r.id = $1`, [seeded.replyId],
      );
      if (change === "new_inbound") {
        expect(result.rows[0]).toEqual({
          status: "suppressed",
          last_error_code: "context_changed",
          state: "AI_ACTIVE",
          escalation_reason_code: null,
          escalation_requested_at: null,
        });
      } else {
        expect(result.rows[0]).toMatchObject({
          status: "suppressed",
          state: change === "manual_takeover" ? "PRELUATA_MANUAL" : "NEEDS_OPERATOR",
        });
      }
    },
  );
});
