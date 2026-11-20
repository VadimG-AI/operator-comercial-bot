import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { createInstagramLocalConversationReader } from "../../src/channels/instagram/localHistory.js";
import { createMetaConversationReader } from "../../src/channels/meta/localHistory.js";
import { createManualTakeoverService } from "../../src/control/manualTakeover.js";
import { createEventRepository } from "../../src/db/eventRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import type { JobRecord } from "../../src/queue/types.js";
import { createProcessEventJobHandler } from "../../src/workers/processEventJob.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const events = createEventRepository(pool);
const reader = createMetaConversationReader(pool);
const instagramReader = createInstagramLocalConversationReader(pool);

beforeAll(async () => {
  await runMigrations(pool);
});

afterAll(async () => {
  await pool.end();
});

async function ingest(
  contactId: string,
  mid: string,
  occurredAt: Date,
  shadowEnabled = false,
  channel: "instagram" | "messenger" = "messenger",
  hasAttachments = false,
  text = `text ${mid}`,
) {
  await events.ingestEvent({
    provider: "meta",
    providerEventId: `111:${channel}:${mid}`,
    eventType: "message.inbound",
    occurredAt,
    payload: {
      channel,
      direction: "inbound",
      providerContactId: contactId,
      providerMessageId: mid,
      text,
      hasAttachments,
      pageId: "111",
      raw: {},
    },
  });
  const stored = await pool.query<{ id: string }>(
    `SELECT id FROM inbound_events
     WHERE provider = 'meta' AND provider_event_id = $1`,
    [`111:${channel}:${mid}`],
  );
  const job = {
    jobType: "PROCESS_EVENT",
    payload: { inboundEventId: stored.rows[0]!.id },
  } as unknown as JobRecord;
  await createProcessEventJobHandler(pool, { shadowEnabled })(job);
}

describe("Meta channel persistence", () => {
  test("an inbound Meta event creates its own contact link and message", async () => {
    const contactId = `psid-${randomUUID()}`;
    const mid = `m_${randomUUID()}`;
    await ingest(contactId, mid, new Date());

    const link = await pool.query(
      `SELECT conversation_id FROM provider_links
       WHERE provider = 'meta' AND channel='messenger' AND external_id = $1`,
      [contactId],
    );
    expect(link.rowCount).toBe(1);
    const message = await pool.query(
      `SELECT provider, direction FROM messages
       WHERE provider='meta' AND channel='messenger' AND provider_message_id = $1`,
      [mid],
    );
    expect(message.rows).toEqual([{ provider: "meta", direction: "inbound" }]);
  });

  test("isolates identical Meta contact and message IDs by channel", async () => {
    const contactId = `shared-contact-${randomUUID()}`;
    const mid = `shared-message-${randomUUID()}`;
    await ingest(contactId, mid, new Date(), false, "messenger");
    await ingest(contactId, mid, new Date(), false, "instagram");

    const links = await pool.query<{
      channel: string;
      external_id: string;
      conversation_id: string;
    }>(
      `SELECT channel, external_id, conversation_id FROM provider_links
       WHERE provider='meta' AND external_id=$1 ORDER BY channel`,
      [contactId],
    );
    expect(links.rows).toHaveLength(2);
    expect(links.rows.map((row) => row.channel)).toEqual(["instagram", "messenger"]);
    expect(new Set(links.rows.map((row) => row.conversation_id)).size).toBe(2);

    const messages = await pool.query<{ channel: string; conversation_id: string }>(
      `SELECT channel, conversation_id FROM messages
       WHERE provider='meta' AND provider_message_id=$1 ORDER BY channel`,
      [mid],
    );
    expect(messages.rows).toHaveLength(2);
    expect(messages.rows.map((row) => row.channel)).toEqual(["instagram", "messenger"]);
    expect(new Set(messages.rows.map((row) => row.conversation_id).filter((id) =>
      links.rows.some((link) => link.conversation_id === id),
    )).size).toBe(2);
  });

  test("Instagram history reads only its channel-scoped messages and preserves flags", async () => {
    const contactId = `shared-contact-${randomUUID()}`;
    const sameMessageId = `shared-message-${randomUUID()}`;
    const outboundMessageId = `instagram-outbound-${randomUUID()}`;
    await ingest(contactId, sameMessageId, new Date("2026-11-03T10:00:00.000Z"), false, "messenger");
    await ingest(contactId, sameMessageId, new Date("2026-11-03T10:00:00.000Z"), false, "instagram", true);

    const observed = await createManualTakeoverService(pool, { reconcileOutboundEchoes: true })
      .observeOutboundMessage({
        kind: "outbound_observation",
        provider: "meta",
        botId: "111",
        channel: "instagram",
        providerContactId: contactId,
        providerMessageId: outboundMessageId,
        text: "Răspuns operator",
        observedAt: new Date("2026-11-03T10:01:00.000Z"),
        payload: { hasAttachments: false },
      });
    expect(observed).toBe("manual");

    const snapshot = await instagramReader.getConversationHistory(contactId);
    expect(snapshot?.complete).toBe(true);
    expect(snapshot?.messages.map((message) => message.providerMessageId)).toEqual([
      outboundMessageId,
      sameMessageId,
    ]);
    expect(snapshot?.messages.map((message) => [message.direction, message.hasAttachments])).toEqual([
      ["outbound", false],
      ["inbound", true],
    ]);
    expect(snapshot?.messages[1]?.text).toBe(`text ${sameMessageId}`);
    expect(snapshot?.messages.every((message) => !("raw" in message))).toBe(true);
    await expect(
      instagramReader.getConversationHistory(`missing-${contactId}`),
    ).resolves.toBeUndefined();
  });

  test("shadow review is queued for a Meta message", async () => {
    const mid = `m_${randomUUID()}`;
    await ingest(`psid-${randomUUID()}`, mid, new Date(), true);
    const jobs = await pool.query(
      `SELECT job.id FROM jobs AS job
       JOIN conversation_draft_windows AS draft_window
         ON draft_window.conversation_id::text = job.payload->>'conversationId'
        AND draft_window.generation::text = job.payload->>'generation'
       JOIN messages AS message ON message.id = draft_window.latest_inbound_message_id
       WHERE job.job_type = 'GENERATE_SHADOW_REVIEW'
         AND message.provider_message_id = $1`,
      [mid],
    );
    expect(jobs.rowCount).toBe(1);
  });

  test("an operator echo pauses the AI and queues no SendPulse reconcile", async () => {
    const contactId = `psid-${randomUUID()}`;
    await ingest(contactId, `m_${randomUUID()}`, new Date());
    const takeover = createManualTakeoverService(pool, { reconcileOutboundEchoes: true });
    const mid = `m_${randomUUID()}`;
    const result = await takeover.observeOutboundMessage({
      kind: "outbound_observation",
      provider: "meta",
      botId: "111",
      channel: "messenger",
      providerContactId: contactId,
      providerMessageId: mid,
      text: "Răspuns operator",
      observedAt: new Date(),
      payload: { hasAttachments: false },
    });
    expect(result).toBe("manual");
    const state = await pool.query(
      `SELECT conversation.state FROM conversations AS conversation
       JOIN provider_links AS link ON link.conversation_id = conversation.id
       WHERE link.provider = 'meta' AND link.external_id = $1`,
      [contactId],
    );
    expect(state.rows[0].state).toBe("PRELUATA_MANUAL");
    const jobs = await pool.query(
      `SELECT count(*)::int AS count FROM jobs AS job
       JOIN messages AS message ON message.id::text = job.payload->>'messageId'
       WHERE job.job_type = 'RECONCILE_OUTBOUND_ECHO'
         AND message.provider_message_id = $1`,
      [mid],
    );
    expect(jobs.rows[0].count).toBe(0);
  });

  test("the local history is complete, newest first, and flags attachments", async () => {
    const contactId = `psid-${randomUUID()}`;
    const older = `m_${randomUUID()}`;
    const newer = `m_${randomUUID()}`;
    await ingest(contactId, older, new Date("2026-10-31T10:00:00.000Z"));
    await ingest(contactId, newer, new Date("2026-10-31T10:01:00.000Z"));

    const snapshot = await reader.getConversationHistory(contactId);
    expect(snapshot?.complete).toBe(true);
    expect(snapshot?.messages.map((message) => message.providerMessageId)).toEqual([
      newer,
      older,
    ]);
    expect(snapshot?.messages[0]).toMatchObject({
      direction: "inbound",
      hasAttachments: false,
      text: `text ${newer}`,
    });
    expect(await reader.getConversationHistory("psid-unknown")).toBeUndefined();
  });

  test("Messenger history excludes same-ID Instagram history for a shared contact", async () => {
    const contactId = `shared-contact-${randomUUID()}`;
    const sameMessageId = `shared-message-${randomUUID()}`;
    await ingest(
      contactId,
      sameMessageId,
      new Date("2026-11-03T10:00:00.000Z"),
      false,
      "instagram",
      false,
      "Instagram only history",
    );
    await ingest(
      contactId,
      sameMessageId,
      new Date("2026-11-03T10:01:00.000Z"),
      false,
      "messenger",
      false,
      "Messenger only history",
    );

    const snapshot = await reader.getConversationHistory(contactId);
    expect(snapshot?.complete).toBe(true);
    expect(snapshot?.messages.map((message) => message.text)).toEqual([
      "Messenger only history",
    ]);
  });
});
