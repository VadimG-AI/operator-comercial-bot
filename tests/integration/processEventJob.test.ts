import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { createEventRepository } from "../../src/db/eventRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import { createJobRepository } from "../../src/queue/jobRepository.js";
import type { JobRecord } from "../../src/queue/types.js";
import { createProcessEventJobHandler } from "../../src/workers/processEventJob.js";
import type { InboundEvent } from "../../src/domain/types.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

const pool = createPool(databaseUrl);
const events = createEventRepository(pool);
const jobs = createJobRepository(pool);
const handleProcessEvent = createProcessEventJobHandler(pool);

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query(
    "TRUNCATE TABLE messages, provider_links, conversations, contacts, inbound_events, jobs CASCADE",
  );
});

afterAll(async () => {
  await pool.end();
});

function sendPulseInboundEvent(
  payload: unknown,
  occurredAt = new Date("2026-10-18T12:00:00.000Z"),
): InboundEvent {
  const eventId = randomUUID();
  return {
    provider: "sendpulse",
    providerEventId: `bot-${eventId}:instagram:message-${eventId}`,
    eventType: "message.inbound",
    occurredAt,
    payload,
  };
}

async function processWithShadow(payload: unknown, occurredAt: Date) {
  await events.ingestEvent(sendPulseInboundEvent(payload, occurredAt));
  const job = await claimEventJob();
  return createProcessEventJobHandler(pool, { shadowEnabled: true })(job);
}

async function claimEventJob() {
  const job = await jobs.claimNextJob("process-event-test", new Date(Date.now() + 1_000), 60);
  if (job === null) throw new Error("Expected a queued PROCESS_EVENT job");
  return job;
}

async function processEventJobFor(event: InboundEvent): Promise<JobRecord> {
  const storedEvent = await pool.query<{ id: string }>(
    "SELECT id FROM inbound_events WHERE provider_event_id=$1",
    [event.providerEventId],
  );
  const inboundEventId = storedEvent.rows[0]?.id;
  if (inboundEventId === undefined) {
    throw new Error("Expected the inbound event to be persisted");
  }

  const queued = await pool.query<JobRecord>(
    `SELECT id, job_type AS "jobType", state, payload, attempts,
            next_attempt_at AS "nextAttemptAt", locked_by AS "lockedBy",
            locked_until AS "lockedUntil", effect_key AS "effectKey",
            effect_receipt AS "effectReceipt", last_error_code AS "lastErrorCode",
            created_at AS "createdAt", updated_at AS "updatedAt",
            completed_at AS "completedAt"
     FROM jobs
     WHERE job_type='PROCESS_EVENT' AND payload->>'inboundEventId'=$1`,
    [inboundEventId],
  );
  const job = queued.rows[0];
  if (job === undefined) {
    throw new Error("Expected a queued PROCESS_EVENT job for the inbound event");
  }
  return job;
}

describe("PROCESS_EVENT SendPulse worker handler", () => {
  test("rejects a missing or blank normalized channel before creating identity", async () => {
    for (const channel of [undefined, "", "   "] as const) {
      const payload = {
        ...(channel === undefined ? {} : { channel }),
        direction: "inbound",
        providerContactId: `missing-channel-contact-${randomUUID()}`,
        providerMessageId: `missing-channel-message-${randomUUID()}`,
        text: "Bună",
      };
      await events.ingestEvent(sendPulseInboundEvent(payload));
      const job = await claimEventJob();
      await expect(handleProcessEvent(job)).rejects.toThrow(
        "Invalid inbound event: channel must be a non-empty string",
      );
    }

    const identity = await pool.query<{ count: string }>(
      `SELECT (SELECT count(*) FROM provider_links)::text
             || ':' || (SELECT count(*) FROM conversations)::text
             || ':' || (SELECT count(*) FROM messages)::text AS count`,
    );
    expect(identity.rows[0]?.count).toBe("0:0:0");
  });

  test("persists incoming media and hands off once without generating a shadow reply", async () => {
    await events.ingestEvent(sendPulseInboundEvent({
      channel: "messenger", direction: "inbound",
      providerContactId: "synthetic-media-contact", providerMessageId: "synthetic-media-message",
      text: "[unsupported-attachment]", hasAttachments: true,
    }));
    const job = await claimEventJob();
    const handle = createProcessEventJobHandler(pool, { shadowEnabled: true });
    const startedAt = new Date();
    await handle(job);
    const finishedAt = new Date();
    await handle(job);
    const result = await pool.query(
      `SELECT m.conversation_id,m.body,c.state,c.escalation_reason_code,
              c.escalation_requested_at,c.human_takeover_at
       FROM messages m JOIN conversations c ON c.id=m.conversation_id
       WHERE m.provider_message_id='synthetic-media-message'`,
    );
    expect(result.rows).toMatchObject([{
      body: "[unsupported-attachment]",
      state: "NEEDS_OPERATOR",
      escalation_reason_code: "context_has_attachments",
      human_takeover_at: null,
    }]);
    expect(result.rows[0].escalation_requested_at).toBeInstanceOf(Date);
    expect(result.rows[0].escalation_requested_at.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    expect(result.rows[0].escalation_requested_at.getTime()).toBeLessThanOrEqual(finishedAt.getTime());
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'")).rows[0].count).toBe(0);
    expect(+(await pool.query("SELECT count(*) FROM audit_log WHERE action='unsupported_media_received' AND entity_id=$1", [result.rows[0].conversation_id])).rows[0].count).toBe(1);
    const handoffs = await pool.query<{
      reason_code: string;
      recommended_action_code: string;
      source_inbound_message_id: string;
      safe_flags: Record<string, unknown>;
    }>(
      `SELECT reason_code, recommended_action_code, source_inbound_message_id, safe_flags
       FROM operator_handoffs WHERE conversation_id=$1`,
      [result.rows[0].conversation_id],
    );
    expect(handoffs.rows).toHaveLength(1);
    expect(handoffs.rows[0]).toMatchObject({
      reason_code: "context_has_attachments",
      recommended_action_code: "review_attachment_and_reply",
      safe_flags: { hasAttachment: true, source: "deterministic_rule", language: "OTHER" },
    });
    expect(handoffs.rows[0]?.source_inbound_message_id).toBeTruthy();
  });

  test("a new attachment escalation resets the previous takeover cycle", async () => {
    const contact = await pool.query<{ id: string }>(
      "INSERT INTO contacts (display_name) VALUES ('Cycle reset customer') RETURNING id",
    );
    const requestedAt = new Date("2026-10-17T12:00:00.000Z");
    const takeoverAt = new Date("2026-10-17T12:30:00.000Z");
    const conversation = await pool.query<{ id: string }>(
      `INSERT INTO conversations
         (contact_id, state, escalation_reason_code, escalation_requested_at, human_takeover_at)
       VALUES ($1, 'AI_ACTIVE', 'previous_reason', $2, $3) RETURNING id`,
      [contact.rows[0]!.id, requestedAt, takeoverAt],
    );
    await pool.query(
      `INSERT INTO provider_links (provider, channel, external_id, contact_id, conversation_id)
       VALUES ('sendpulse', 'instagram', 'cycle-reset-contact', $1, $2)`,
      [contact.rows[0]!.id, conversation.rows[0]!.id],
    );
    await events.ingestEvent(sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId: "cycle-reset-contact",
      providerMessageId: "cycle-reset-message",
      text: "[unsupported-attachment]",
      hasAttachments: true,
    }));
    const job = await claimEventJob();
    const startedAt = new Date();
    await handleProcessEvent(job);
    const finishedAt = new Date();

    const state = await pool.query<{
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date | null;
    }>(
      `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [conversation.rows[0]!.id],
    );
    expect(state.rows[0]).toMatchObject({
      state: "NEEDS_OPERATOR",
      escalation_reason_code: "context_has_attachments",
      human_takeover_at: null,
    });
    expect(state.rows[0]?.escalation_requested_at.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    expect(state.rows[0]?.escalation_requested_at.getTime()).toBeLessThanOrEqual(finishedAt.getTime());
  });

  test("v4_schedules_images_and_reactions_for_review_but_hands_off_unsupported_media", async () => {
    const handleV4 = createProcessEventJobHandler(pool, {
      shadowEnabled: true,
      sellerEngine: "v4",
    });
    const cases = [
      {
        contactId: "v4-image-contact",
        messageId: "v4-image-message",
        attachment: { type: "image", payload: { url: "https://cdn.example/photo.jpg" } },
        text: "[unsupported-attachment]",
      },
      {
        contactId: "v4-reaction-contact",
        messageId: "v4-reaction-message",
        attachment: { type: "sticker", payload: { url: "https://cdn.example/like.png" } },
        text: "[unsupported-attachment]",
      },
      {
        contactId: "v4-audio-contact",
        messageId: "v4-audio-message",
        attachment: { type: "audio", payload: { url: "https://cdn.example/voice.mp3" } },
        text: "[unsupported-attachment]",
      },
    ];

    for (const item of cases) {
      const event = sendPulseInboundEvent({
        channel: "messenger",
        direction: "inbound",
        providerContactId: item.contactId,
        providerMessageId: item.messageId,
        text: item.text,
        hasAttachments: true,
        raw: { message: { attachments: [item.attachment] } },
      });
      await events.ingestEvent(event);
      await handleV4(await processEventJobFor(event));
    }

    const scheduled = await pool.query<{ provider_message_id: string }>(
      `SELECT message.provider_message_id
       FROM jobs AS job
        JOIN conversation_draft_windows AS draft_window
          ON draft_window.conversation_id = (job.payload->>'conversationId')::uuid
        JOIN messages AS message ON message.id = draft_window.latest_inbound_message_id
       WHERE job.job_type='GENERATE_SHADOW_REVIEW' ORDER BY message.provider_message_id`,
    );
    expect(scheduled.rows.map((row) => row.provider_message_id)).toEqual([
      "v4-image-message",
      "v4-reaction-message",
    ]);
    expect(+(await pool.query(
      "SELECT count(*) FROM operator_handoffs WHERE reason_code='context_has_attachments'",
    )).rows[0].count).toBe(1);
    const audioOwnership = await pool.query<{
      owner: string;
      owner_source: string;
      owner_until: Date | null;
    }>(
      `SELECT sales.owner, sales.owner_source, sales.owner_until
       FROM conversation_sales_state AS sales
       JOIN provider_links AS link ON link.conversation_id=sales.conversation_id
       WHERE link.provider='sendpulse' AND link.channel='messenger'
         AND link.external_id=$1`,
      ["v4-audio-contact"],
    );
    expect(audioOwnership.rows).toEqual([{
      owner: "operator_required",
      owner_source: "ai",
      owner_until: null,
    }]);
  });

  test("v4_reactivates_AI_on_the_next_inbound_after_the_60_minute_operator_pause", async () => {
    const contact = await pool.query<{ id: string }>(
      "INSERT INTO contacts DEFAULT VALUES RETURNING id",
    );
    const conversation = await pool.query<{ id: string }>(
      `INSERT INTO conversations
         (contact_id, state, manual_pause_until, escalation_reason_code,
          escalation_requested_at, human_takeover_at)
       VALUES ($1, 'PRELUATA_MANUAL', now() - interval '1 minute', 'manual_takeover',
               now() - interval '61 minutes', now() - interval '61 minutes')
       RETURNING id`,
      [contact.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO provider_links (provider, channel, external_id, contact_id, conversation_id)
       VALUES ('sendpulse', 'instagram', 'v4-expired-lease-contact', $1, $2)`,
      [contact.rows[0]!.id, conversation.rows[0]!.id],
    );
    await events.ingestEvent(sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId: "v4-expired-lease-contact",
      providerMessageId: "v4-expired-lease-message",
      text: "Cât costă Crema Avocado?",
    }));

    await createProcessEventJobHandler(pool, {
      shadowEnabled: true,
      sellerEngine: "v4",
    })(await claimEventJob());

    const state = await pool.query<{
      conversation_state: string;
      owner: string;
      owner_source: string;
      owner_until: Date | null;
      last_inbound_message_id: string;
    }>(
      `SELECT conversation.state AS conversation_state, sales.owner, sales.owner_source,
              sales.owner_until, sales.last_inbound_message_id
       FROM conversations AS conversation
       JOIN conversation_sales_state AS sales ON sales.conversation_id=conversation.id
       WHERE conversation.id=$1`,
      [conversation.rows[0]!.id],
    );
    expect(state.rows[0]).toMatchObject({
      conversation_state: "AI_ACTIVE",
      owner: "ai",
      owner_source: "system",
      owner_until: null,
    });
    expect(state.rows[0]?.last_inbound_message_id).toBeTruthy();
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'")).rows[0].count).toBe(1);
  });

  test("v4_schedules_passive_review_while_the_60_minute_operator_pause_is_active", async () => {
    const contact = await pool.query<{ id: string }>(
      "INSERT INTO contacts DEFAULT VALUES RETURNING id",
    );
    const conversation = await pool.query<{ id: string }>(
      `INSERT INTO conversations
         (contact_id, state, manual_pause_until, escalation_reason_code,
          escalation_requested_at, human_takeover_at)
       VALUES ($1, 'PRELUATA_MANUAL', now() + interval '30 minutes', 'manual_takeover',
               now() - interval '30 minutes', now() - interval '30 minutes')
       RETURNING id`,
      [contact.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO provider_links (provider, channel, external_id, contact_id, conversation_id)
       VALUES ('sendpulse', 'instagram', 'v4-active-pause-contact', $1, $2)`,
      [contact.rows[0]!.id, conversation.rows[0]!.id],
    );
    await events.ingestEvent(sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId: "v4-active-pause-contact",
      providerMessageId: "v4-active-pause-message",
      text: "Mai am o întrebare",
    }));

    await createProcessEventJobHandler(pool, {
      shadowEnabled: true,
      sellerEngine: "v4",
    })(await claimEventJob());

    const state = await pool.query<{ state: string }>(
      "SELECT state FROM conversations WHERE id=$1",
      [conversation.rows[0]!.id],
    );
    expect(state.rows[0]?.state).toBe("PRELUATA_MANUAL");
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'")).rows[0].count).toBe(1);
  });

  test("v4_schedules_passive_review_for_a_permanent_dashboard_owner_without_changing_ownership", async () => {
    const contact = await pool.query<{ id: string }>(
      "INSERT INTO contacts DEFAULT VALUES RETURNING id",
    );
    const conversation = await pool.query<{ id: string }>(
      `INSERT INTO conversations
         (contact_id, state, escalation_reason_code,
          escalation_requested_at, human_takeover_at)
       VALUES ($1, 'PRELUATA_MANUAL', 'manual_takeover', now(), now()) RETURNING id`,
      [contact.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO provider_links (provider, channel, external_id, contact_id, conversation_id)
       VALUES ('sendpulse', 'instagram', 'v4-dashboard-owner-contact', $1, $2)`,
      [contact.rows[0]!.id, conversation.rows[0]!.id],
    );
    await events.ingestEvent(sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId: "v4-dashboard-owner-contact",
      providerMessageId: "v4-dashboard-owner-message",
      text: "Cât costă Crema Avocado?",
    }));

    await createProcessEventJobHandler(pool, {
      shadowEnabled: true,
      sellerEngine: "v4",
    })(await claimEventJob());

    const owner = await pool.query<{
      owner: string;
      owner_source: string;
      owner_until: Date | null;
      conversation_state: string;
    }>(
      `SELECT sales.owner, sales.owner_source, sales.owner_until, conversation.state AS conversation_state
       FROM conversation_sales_state AS sales
       JOIN conversations AS conversation ON conversation.id=sales.conversation_id
       WHERE sales.conversation_id=$1`,
      [conversation.rows[0]!.id],
    );
    expect(owner.rows[0]).toMatchObject({
      owner: "human",
      owner_source: "dashboard",
      owner_until: null,
      conversation_state: "PRELUATA_MANUAL",
    });
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'")).rows[0].count).toBe(1);
  });

  test("persists one inbound conversation graph and returns the same receipt on replay", async () => {
    const event = sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId: "sendpulse-contact-123",
      providerMessageId: "sendpulse-message-456",
      text: "Bună, cât costă produsul?",
      botId: "sendpulse-bot-789",
      pageId: "instagram-page-012",
      raw: { message: { id: "sendpulse-message-456" } },
    });

    await expect(events.ingestEvent(event)).resolves.toBe("accepted");
    const job = await claimEventJob();

    const firstReceipt = await handleProcessEvent(job);
    const replayReceipt = await handleProcessEvent(job);
    const inboundEventId = (job.payload as { inboundEventId: string }).inboundEventId;

    expect(firstReceipt).toEqual(expect.any(String));
    expect(replayReceipt).toBe(firstReceipt);

    const counts = await pool.query<{
      contacts: number;
      conversations: number;
      provider_links: number;
      inbound_messages: number;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM contacts) AS contacts,
         (SELECT COUNT(*)::int FROM conversations) AS conversations,
         (SELECT COUNT(*)::int FROM provider_links WHERE provider = 'sendpulse') AS provider_links,
         (SELECT COUNT(*)::int FROM messages
          WHERE provider = 'sendpulse' AND direction = 'inbound') AS inbound_messages`,
    );
    expect(counts.rows[0]).toEqual({
      contacts: 1,
      conversations: 1,
      provider_links: 1,
      inbound_messages: 1,
    });

    const shadowJobs = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM jobs WHERE job_type = 'GENERATE_SHADOW_REVIEW'",
    );
    expect(shadowJobs.rows[0]?.count).toBe(0);

    const stored = await pool.query<{
      body: string | null;
      direction: string;
      event_processed_at: Date | null;
      provider_message_id: string | null;
    }>(
      `SELECT message.body, message.direction, message.provider_message_id,
              event.processed_at AS event_processed_at
       FROM inbound_events AS event
       JOIN messages AS message ON message.provider_message_id = $1
       WHERE event.id = $2`,
      ["sendpulse-message-456", inboundEventId],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]).toMatchObject({
      body: "Bună, cât costă produsul?",
      direction: "inbound",
      provider_message_id: "sendpulse-message-456",
    });
    expect(stored.rows[0]?.event_processed_at).toBeInstanceOf(Date);
  });

  test("enqueues_one_idempotent_shadow_review_job_only_when_enabled", async () => {
    const event = sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId: "sendpulse-contact-shadow",
      providerMessageId: "sendpulse-message-shadow",
      text: "Bună, am o întrebare despre produs.",
    });

    await expect(events.ingestEvent(event)).resolves.toBe("accepted");
    const job = await claimEventJob();
    const handleWithShadow = createProcessEventJobHandler(pool, {
      shadowEnabled: true,
    });

    await handleWithShadow(job);
    await handleWithShadow(job);

    const message = await pool.query<{ id: string }>(
      "SELECT id FROM messages WHERE provider_message_id = $1",
      ["sendpulse-message-shadow"],
    );
    const messageId = message.rows[0]?.id;
    expect(messageId).toBeDefined();

    const shadowJobs = await pool.query<{
      job_type: string;
      effect_key: string;
      payload: { conversationId: string; generation: number };
      next_attempt_at: Date;
    }>(
      `SELECT job_type, effect_key, payload, next_attempt_at
       FROM jobs
       WHERE job_type = 'GENERATE_SHADOW_REVIEW'`,
    );

    const conversationId = (await pool.query<{ conversation_id: string }>(
      "SELECT conversation_id FROM messages WHERE id = $1",
      [messageId],
    )).rows[0]?.conversation_id;

    expect(shadowJobs.rows).toHaveLength(1);
    expect(shadowJobs.rows[0]).toEqual({
      job_type: "GENERATE_SHADOW_REVIEW",
      effect_key: `generate-shadow-review:${conversationId}:1`,
      payload: { conversationId, generation: 1 },
      next_attempt_at: expect.any(Date),
    });
    expect(shadowJobs.rows[0]?.next_attempt_at.getTime()).toBe(
      new Date("2026-10-18T12:00:08.000Z").getTime(),
    );
  });

  test("enqueues_shadow_review_when_a_persisted_message_is_replayed_with_shadow_enabled", async () => {
    const event = sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId: "sendpulse-contact-shadow-replay",
      providerMessageId: "sendpulse-message-shadow-replay",
      text: "Bună, am o întrebare despre produs.",
    });

    await expect(events.ingestEvent(event)).resolves.toBe("accepted");
    const job = await claimEventJob();
    await handleProcessEvent(job);
    const handleWithShadow = createProcessEventJobHandler(pool, {
      shadowEnabled: true,
    });
    await handleWithShadow(job);
    await handleWithShadow(job);

    const shadowJobs = await pool.query<{ effect_key: string }>(
      "SELECT effect_key FROM jobs WHERE job_type = 'GENERATE_SHADOW_REVIEW'",
    );
    expect(shadowJobs.rows).toHaveLength(1);
    expect(shadowJobs.rows[0]?.effect_key).toMatch(
      /^generate-shadow-review:[0-9a-f-]{36}:1$/i,
    );
  });

  test("coalesces fragments into one conversation window and recalculates generation 2 due time", async () => {
    const contactId = "coalesce-contact";
    const firstAt = new Date(Date.now() + 60_000);
    await processWithShadow({
      channel: "instagram",
      direction: "inbound",
      providerContactId: contactId,
      providerMessageId: "coalesce-message-1",
      text: "Bună",
    }, firstAt);
    await processWithShadow({
      channel: "instagram",
      direction: "inbound",
      providerContactId: contactId,
      providerMessageId: "coalesce-message-2",
      text: "Cât costă?",
    }, new Date(firstAt.getTime() + 7_000));

    const rows = await pool.query<{
      count: number;
      generation: string;
      first_inbound_at: Date;
      latest_inbound_at: Date;
      due_at: Date;
    }>(
      `SELECT count(*)::int AS count, MAX(generation)::text AS generation,
              MIN(first_inbound_at) AS first_inbound_at,
              MIN(latest_inbound_at) AS latest_inbound_at, MIN(due_at) AS due_at
       FROM conversation_draft_windows w
       JOIN provider_links p ON p.conversation_id = w.conversation_id
       WHERE p.external_id = $1`,
      [contactId],
    );
    const message = await pool.query<{ id: string; conversation_id: string }>(
      "SELECT id, conversation_id FROM messages WHERE provider_message_id = $1",
      ["coalesce-message-2"],
    );
    const jobRows = await pool.query<{ effect_key: string; payload: unknown }>(
      "SELECT effect_key, payload FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW' ORDER BY created_at, id",
    );

    expect(rows.rows[0]).toEqual({
      count: 1,
      generation: "2",
      first_inbound_at: firstAt,
      latest_inbound_at: new Date(firstAt.getTime() + 7_000),
      due_at: new Date(firstAt.getTime() + 15_000),
    });
    expect(jobRows.rows).toEqual([
      {
        effect_key: `generate-shadow-review:${message.rows[0]?.conversation_id}:1`,
        payload: { conversationId: message.rows[0]?.conversation_id, generation: 1 },
      },
      {
        effect_key: `generate-shadow-review:${message.rows[0]?.conversation_id}:2`,
        payload: { conversationId: message.rows[0]?.conversation_id, generation: 2 },
      },
    ]);
  });

  test("caps continued fragments at 20 seconds from the first inbound", async () => {
    const contactId = "hard-maximum-contact";
    const firstAt = new Date(Date.now() + 60_000);
    for (const [index, offset] of [0, 7_000, 14_000, 19_000].entries()) {
      await processWithShadow({
        channel: "instagram",
        direction: "inbound",
        providerContactId: contactId,
        providerMessageId: `hard-max-message-${index}`,
        text: `Fragment ${index}`,
      }, new Date(firstAt.getTime() + offset));
    }

    const window = await pool.query<{
      generation: string;
      first_inbound_at: Date;
      latest_inbound_at: Date;
      due_at: Date;
    }>(
      `SELECT w.generation::text, w.first_inbound_at, w.latest_inbound_at, w.due_at
       FROM conversation_draft_windows w
       JOIN provider_links p ON p.conversation_id = w.conversation_id
       WHERE p.external_id = $1`,
      [contactId],
    );
    expect(window.rows[0]).toEqual({
      generation: "4",
      first_inbound_at: firstAt,
      latest_inbound_at: new Date(firstAt.getTime() + 19_000),
      due_at: new Date(firstAt.getTime() + 20_000),
    });
  });

  test("keeps independent windows and generation effect keys for different conversations", async () => {
    const firstAt = new Date(Date.now() + 60_000);
    await processWithShadow({
      channel: "instagram", direction: "inbound", providerContactId: "independent-a",
      providerMessageId: "independent-message-a", text: "Bună",
    }, firstAt);
    await processWithShadow({
      channel: "instagram", direction: "inbound", providerContactId: "independent-b",
      providerMessageId: "independent-message-b", text: "Bună",
    }, new Date(firstAt.getTime() + 1_000));

    const rows = await pool.query<{ conversation_id: string; generation: string }>(
      `SELECT w.conversation_id, w.generation::text
       FROM conversation_draft_windows w
       JOIN provider_links p ON p.conversation_id = w.conversation_id
       WHERE p.external_id = ANY($1::text[]) ORDER BY p.external_id`,
      [["independent-a", "independent-b"]],
    );
    const jobRows = await pool.query<{ effect_key: string; payload: unknown }>(
      "SELECT effect_key, payload FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW' ORDER BY effect_key",
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.map((row) => row.generation)).toEqual(["1", "1"]);
    expect(rows.rows[0]?.conversation_id).not.toBe(rows.rows[1]?.conversation_id);
    expect(jobRows.rows).toEqual(
      rows.rows
        .map((row) => ({
          effect_key: `generate-shadow-review:${row.conversation_id}:1`,
          payload: { conversationId: row.conversation_id, generation: 1 },
        }))
        .sort((a, b) => a.effect_key.localeCompare(b.effect_key)),
    );
  });

  test.each([
    ["attachment", { text: "[unsupported-attachment]", hasAttachments: true }, "context_has_attachments", "review_attachment_and_reply"],
    ["human request", { text: "Vreau să vorbesc cu un operator." }, "human_request", "take_conversation"],
    ["complaint", { text: "Vreau banii înapoi pentru produs." }, "complaint", "review_complaint"],
  ])("immediately escalates %s without scheduling a model generation", async (_label, content, reason, action) => {
    const providerContactId = `immediate-${randomUUID()}`;
    const providerMessageId = `immediate-message-${randomUUID()}`;
    await processWithShadow({
      channel: "instagram",
      direction: "inbound",
      providerContactId,
      providerMessageId,
      ...content,
    }, new Date(Date.now() + 60_000));
    const result = await pool.query<{ id: string; state: string; escalation_reason_code: string }>(
      `SELECT c.id, c.state, c.escalation_reason_code
       FROM conversations c JOIN provider_links p ON p.conversation_id = c.id
       WHERE p.external_id = $1`,
      [providerContactId],
    );
    expect(result.rows[0]).toMatchObject({ state: "NEEDS_OPERATOR", escalation_reason_code: reason });
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'")).rows[0].count).toBe(0);
    const handoffs = await pool.query<{
      reason_code: string;
      recommended_action_code: string;
      source_inbound_message_id: string;
    }>(
      `SELECT handoff.reason_code, handoff.recommended_action_code,
              handoff.source_inbound_message_id
       FROM operator_handoffs AS handoff
       JOIN conversations AS conversation ON conversation.id=handoff.conversation_id
       WHERE conversation.id=$1`,
      [result.rows[0]!.id],
    );
    const message = await pool.query<{ id: string }>(
      "SELECT id FROM messages WHERE provider_message_id=$1 AND direction='inbound'",
      [providerMessageId],
    );
    expect(handoffs.rows).toEqual([{
      reason_code: reason,
      recommended_action_code: action,
      source_inbound_message_id: message.rows[0]!.id,
    }]);
  });

  test("does not duplicate or create direct handoffs without a transition, then records a later cycle", async () => {
    const providerContactId = `immediate-cycle-${randomUUID()}`;
    const firstMessageId = `cycle-first-${randomUUID()}`;
    await events.ingestEvent(sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId,
      providerMessageId: firstMessageId,
      text: "[unsupported-attachment] Ana Popescu +37369123456, str. Stefan cel Mare 10, SKU SD40985",
      hasAttachments: true,
    }, new Date("2026-10-18T12:00:00.000Z")));
    const firstJob = await claimEventJob();
    await handleProcessEvent(firstJob);
    await handleProcessEvent(firstJob);

    const first = await pool.query<{ id: string; conversation_id: string }>(
      `SELECT message.id, message.conversation_id FROM messages AS message
       WHERE message.provider_message_id=$1 AND message.direction='inbound'`,
      [firstMessageId],
    );
    expect(first.rows).toHaveLength(1);
    const firstHandoffs = await pool.query<{ source_inbound_message_id: string; safe_flags: Record<string, unknown> }>(
      `SELECT source_inbound_message_id, safe_flags FROM operator_handoffs
       WHERE conversation_id=$1`,
      [first.rows[0]!.conversation_id],
    );
    expect(firstHandoffs.rows).toHaveLength(1);
    expect(firstHandoffs.rows[0]).toMatchObject({
      source_inbound_message_id: first.rows[0]!.id,
      safe_flags: { hasAttachment: true, source: "deterministic_rule", language: "OTHER" },
    });
    const firstHandoffJson = JSON.stringify(firstHandoffs.rows[0]);
    for (const privateValue of [
      "Ana Popescu",
      "+37369123456",
      "str. Stefan cel Mare 10",
      "SD40985",
      "[unsupported-attachment]",
    ]) {
      expect(firstHandoffJson).not.toContain(privateValue);
    }

    await events.ingestEvent(sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId,
      providerMessageId: `cycle-no-transition-${randomUUID()}`,
      text: "Vreau banii înapoi.",
    }, new Date("2026-10-18T12:00:05.000Z")));
    const noTransitionJob = await claimEventJob();
    await handleProcessEvent(noTransitionJob);
    expect(+(await pool.query(
      "SELECT count(*) FROM operator_handoffs WHERE conversation_id=$1",
      [first.rows[0]!.conversation_id],
    )).rows[0].count).toBe(1);

    await pool.query(
      `UPDATE conversations SET state='AI_ACTIVE', human_takeover_at=NULL,
         manual_pause_until=NULL WHERE id=$1`,
      [first.rows[0]!.conversation_id],
    );
    const nextMessageId = `cycle-next-${randomUUID()}`;
    await events.ingestEvent(sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId,
      providerMessageId: nextMessageId,
      text: "Vreau să vorbesc cu un operator.",
    }, new Date("2026-10-18T12:00:10.000Z")));
    const nextJob = await claimEventJob();
    await handleProcessEvent(nextJob);
    const cycles = await pool.query<{
      source_inbound_message_id: string;
      reason_code: string;
      recommended_action_code: string;
    }>(
      `SELECT handoff.source_inbound_message_id, handoff.reason_code,
              handoff.recommended_action_code
       FROM operator_handoffs AS handoff
       WHERE conversation_id=$1 ORDER BY created_at, id`,
      [first.rows[0]!.conversation_id],
    );
    const nextMessage = await pool.query<{ id: string }>(
      "SELECT id FROM messages WHERE provider_message_id=$1 AND direction='inbound'",
      [nextMessageId],
    );
    expect(cycles.rows).toHaveLength(2);
    expect(cycles.rows[0]).toMatchObject({
      source_inbound_message_id: first.rows[0]!.id,
      reason_code: "context_has_attachments",
      recommended_action_code: "review_attachment_and_reply",
    });
    expect(cycles.rows[1]).toEqual({
      source_inbound_message_id: nextMessage.rows[0]!.id,
      reason_code: "human_request",
      recommended_action_code: "take_conversation",
    });
  });

  test("rejects invalid normalized payload without marking the inbound event processed", async () => {
    const event = sendPulseInboundEvent({
      channel: "instagram",
      direction: "inbound",
      providerContactId: "sendpulse-contact-invalid",
      providerMessageId: "sendpulse-message-invalid",
      text: "",
    });

    await expect(events.ingestEvent(event)).resolves.toBe("accepted");
    const job = await claimEventJob();

    await expect(handleProcessEvent(job)).rejects.toThrow();

    const stored = await pool.query<{ processed_at: Date | null }>(
      "SELECT processed_at FROM inbound_events WHERE id = $1",
      [(job.payload as { inboundEventId: string }).inboundEventId],
    );
    expect(stored.rows[0]?.processed_at).toBeNull();
  });
});
