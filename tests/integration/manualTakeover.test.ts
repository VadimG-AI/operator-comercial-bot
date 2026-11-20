import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import type { SendPulseClient } from "../../src/channels/sendpulse/client.js";
import {
  createOutboundService,
  createPostgresOutboundReplyStore,
} from "../../src/channels/sendpulse/outboundService.js";
import {
  createManualTakeoverService,
} from "../../src/control/manualTakeover.js";
import { createConversationControl } from "../../src/control/conversationControl.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import type { OutboundObservation } from "../../src/domain/types.js";
import { scheduleDraftWindow } from "../../src/db/conversationWorkflowRepository.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

const pool = createPool(databaseUrl);

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query(
    "TRUNCATE TABLE audit_log, outbound_replies, provider_links, conversations, contacts CASCADE",
  );
});

afterAll(async () => {
  await pool.end();
});

async function seedConversation(): Promise<{
  conversationId: string;
  replyId: string;
}> {
  const contact = await pool.query<{ id: string }>(
    "INSERT INTO contacts (display_name) VALUES ('Test') RETURNING id",
  );
  const conversation = await pool.query<{ id: string }>(
    "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
    [contact.rows[0]!.id],
  );
  await pool.query(
    `INSERT INTO provider_links
       (provider, channel, external_id, contact_id, conversation_id)
     VALUES ('sendpulse', 'instagram', 'contact-instagram-demo', $1, $2)`,
    [contact.rows[0]!.id, conversation.rows[0]!.id],
  );
  const reply = await pool.query<{ id: string }>(
    `INSERT INTO outbound_replies
       (conversation_id, recipient_id, body, channel, status, effect_key)
     VALUES ($1, 'contact-instagram-demo', 'Răspuns AI', 'instagram', 'approved', $2)
     RETURNING id`,
    [conversation.rows[0]!.id, `reply:${conversation.rows[0]!.id}`],
  );
  return {
    conversationId: conversation.rows[0]!.id,
    replyId: reply.rows[0]!.id,
  };
}

function observation(providerMessageId: string): OutboundObservation {
  return {
    kind: "outbound_observation",
    provider: "sendpulse",
    botId: "bot-instagram-demo",
    channel: "instagram",
    providerContactId: "contact-instagram-demo",
    providerMessageId,
    text: "Mesaj operator",
    observedAt: new Date("2026-10-18T12:00:00.000Z"),
    payload: {},
  };
}

describe("manual takeover", () => {
  test("scopes outbound echoes and provider-link lookup by Meta channel", async () => {
    const contactId = `shared-meta-contact-${Date.now()}`;
    const messageId = `shared-meta-message-${Date.now()}`;
    const createLinkedConversation = async (channel: "messenger" | "instagram") => {
      const contact = await pool.query<{ id: string }>(
        "INSERT INTO contacts DEFAULT VALUES RETURNING id",
      );
      const conversation = await pool.query<{ id: string }>(
        "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
        [contact.rows[0]!.id],
      );
      await pool.query(
        `INSERT INTO provider_links
           (provider, channel, external_id, contact_id, conversation_id)
         VALUES ('meta', $1, $2, $3, $4)`,
        [channel, contactId, contact.rows[0]!.id, conversation.rows[0]!.id],
      );
      return conversation.rows[0]!.id;
    };
    const messengerConversationId = await createLinkedConversation("messenger");
    const instagramConversationId = await createLinkedConversation("instagram");
    const messengerTarget = await pool.query<{ id: string }>(
      `INSERT INTO messages
         (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
       VALUES ($1, 'inbound', 'meta', 'messenger', $2, 'Messenger target', now())
       RETURNING id`,
      [messengerConversationId, `target-${contactId}`],
    );
    await pool.query(
      `INSERT INTO outbound_replies
         (conversation_id, recipient_id, body, channel, effect_key, status,
          provider_message_id, sent_at)
       VALUES ($1, $2, 'Our Messenger reply', 'messenger', $3, 'sent', $4, now())`,
      [
        messengerConversationId,
        contactId,
        `follow-up:${messengerTarget.rows[0]!.id}:1`,
        messageId,
      ],
    );

    const takeover = createManualTakeoverService(pool);
    const instagramEcho: OutboundObservation = {
      kind: "outbound_observation",
      provider: "meta",
      botId: "111",
      channel: "instagram",
      providerContactId: contactId,
      providerMessageId: messageId,
      text: "Instagram operator reply",
      observedAt: new Date("2026-10-18T12:00:00.000Z"),
      payload: { channel: "instagram", hasAttachments: false },
    };
    const messengerEcho = { ...instagramEcho, channel: "messenger" as const };

    await expect(takeover.observeOutboundMessage(instagramEcho)).resolves.toBe("manual");
    await expect(takeover.observeOutboundMessage(messengerEcho)).resolves.toBe("own");

    const persisted = await pool.query<{
      channel: string;
      conversation_id: string;
      provider_message_id: string;
    }>(
      `SELECT channel, conversation_id, provider_message_id FROM messages
       WHERE provider='meta' AND provider_message_id=$1`,
      [messageId],
    );
    expect(persisted.rows).toEqual([{
      channel: "instagram",
      conversation_id: instagramConversationId,
      provider_message_id: messageId,
    }]);
    const states = await pool.query<{ channel: string; state: string }>(
      `SELECT link.channel, conversation.state
       FROM provider_links AS link
       JOIN conversations AS conversation ON conversation.id=link.conversation_id
       WHERE link.provider='meta' AND link.external_id=$1 ORDER BY link.channel`,
      [contactId],
    );
    expect(states.rows).toEqual([
      { channel: "instagram", state: "PRELUATA_MANUAL" },
      { channel: "messenger", state: "AI_ACTIVE" },
    ]);
    expect(messengerConversationId).not.toBe(instagramConversationId);
  });

  test("does not classify a same-channel reply as own across providers", async () => {
    const { conversationId: sendpulseConversationId } = await seedConversation();
    const sharedMessageId = `shared-provider-mid-${Date.now()}`;
    const metaContact = await pool.query<{ id: string }>(
      "INSERT INTO contacts DEFAULT VALUES RETURNING id",
    );
    const metaConversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
      [metaContact.rows[0]!.id],
    );
    const metaTarget = await pool.query<{ id: string }>(
      `INSERT INTO messages
         (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
       VALUES ($1, 'inbound', 'meta', 'instagram', $2, 'Meta target', now())
       RETURNING id`,
      [metaConversation.rows[0]!.id, `meta-target-${Date.now()}`],
    );
    await pool.query(
      `INSERT INTO outbound_replies
         (conversation_id, recipient_id, body, channel, effect_key, status,
          provider_message_id, sent_at)
       VALUES ($1, 'meta-recipient', 'Meta reply', 'instagram', $2, 'sent', $3, now())`,
      [
        metaConversation.rows[0]!.id,
        `follow-up:${metaTarget.rows[0]!.id}:1`,
        sharedMessageId,
      ],
    );

    const takeover = createManualTakeoverService(pool);
    await expect(
      takeover.observeOutboundMessage(observation(sharedMessageId)),
    ).resolves.toBe("manual");

    const echo = await pool.query<{ conversation_id: string }>(
      `SELECT conversation_id FROM messages
       WHERE provider='sendpulse' AND channel='instagram' AND provider_message_id=$1`,
      [sharedMessageId],
    );
    expect(echo.rows).toEqual([{ conversation_id: sendpulseConversationId }]);
    const states = await pool.query<{ conversation_id: string; state: string }>(
      `SELECT id AS conversation_id, state FROM conversations
       WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[sendpulseConversationId, metaConversation.rows[0]!.id]],
    );
    expect(states.rows).toHaveLength(2);
    expect(states.rows.find((row) => row.conversation_id === sendpulseConversationId)?.state)
      .toBe("PRELUATA_MANUAL");
    expect(states.rows.find((row) => row.conversation_id === metaConversation.rows[0]!.id)?.state)
      .toBe("AI_ACTIVE");
  });

  test("manual_observation_wins_before_ai_delivery_and_pauses_60_minutes", async () => {
    const { conversationId, replyId } = await seedConversation();
    const takeover = createManualTakeoverService(pool);

    await expect(
      takeover.observeOutboundMessage(observation("manual-mid-1")),
    ).resolves.toBe("manual");

    const conversation = await pool.query<{
      manual_pause_until: Date;
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT state, manual_pause_until, escalation_reason_code,
              escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [conversationId],
    );
    const reply = await pool.query<{ status: string }>(
      "SELECT status FROM outbound_replies WHERE id = $1",
      [replyId],
    );
    expect(conversation.rows[0]).toEqual({
      state: "PRELUATA_MANUAL",
      manual_pause_until: new Date("2026-10-18T13:00:00.000Z"),
      escalation_reason_code: "manual_takeover",
      escalation_requested_at: new Date("2026-10-18T12:00:00.000Z"),
      human_takeover_at: new Date("2026-10-18T12:00:00.000Z"),
    });
    expect(conversation.rows[0]!.human_takeover_at.getTime()).toBeGreaterThanOrEqual(
      conversation.rows[0]!.escalation_requested_at.getTime(),
    );
    expect(reply.rows[0]?.status).toBe("suppressed");

    const client: SendPulseClient = {
      sendText: vi.fn(async () => ({ providerMessageId: "should-not-send" })),
    };
    const outbound = createOutboundService({
      aiResponds: true,
      sendMode: "live",
      store: createPostgresOutboundReplyStore(pool),
      client,
    });
    await expect(outbound.sendPreparedReply(replyId)).resolves.toBe("suppressed");
    expect(client.sendText).not.toHaveBeenCalled();
  });

  test("outbound page takeover closes the active draft window with its existing audit and suppression", async () => {
    const { conversationId, replyId } = await seedConversation();
    await pool.query("UPDATE outbound_replies SET status='pending' WHERE id=$1", [replyId]);
    const inboundAt = new Date("2026-10-18T11:59:00.000Z");
    const inbound = await pool.query<{ id: string }>(
      `INSERT INTO messages
         (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
       VALUES ($1, 'inbound', 'sendpulse', 'instagram', 'window-anchor-before-takeover', 'Bună', $2)
       RETURNING id`,
      [conversationId, inboundAt],
    );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await scheduleDraftWindow(client, {
        conversationId,
        latestInboundMessageId: inbound.rows[0]!.id,
        latestInboundAt: inboundAt,
        firstInboundAt: inboundAt,
        dueAt: new Date(inboundAt.getTime() + 8_000),
      });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const takeover = createManualTakeoverService(pool);
    await expect(
      takeover.observeOutboundMessage({
        ...observation("manual-mid-closes-window"),
        observedAt: new Date("2026-10-18T12:00:00.000Z"),
      }),
    ).resolves.toBe("manual");

    const window = await pool.query<{ status: string }>(
      "SELECT status FROM conversation_draft_windows WHERE conversation_id=$1",
      [conversationId],
    );
    const reply = await pool.query<{ status: string }>(
      "SELECT status FROM outbound_replies WHERE id=$1",
      [replyId],
    );
    const audits = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_log
       WHERE action='manual_takeover' AND entity_type='conversation' AND entity_id=$1`,
      [conversationId],
    );
    expect(window.rows[0]?.status).toBe("closed");
    expect(reply.rows[0]?.status).toBe("suppressed");
    expect(audits.rows[0]?.count).toBe(1);
  });

  test("direct dashboard takeover uses one timestamp for a zero-duration escalation", async () => {
    const { conversationId } = await seedConversation();
    const takeover = createManualTakeoverService(pool);
    const startedAt = new Date();
    await takeover.takeOverConversation(
      conversationId,
      new Date("2026-11-01T12:00:00.000Z"),
      "dashboard",
    );
    const finishedAt = new Date();

    const row = await pool.query<{
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [conversationId],
    );
    expect(row.rows[0]?.state).toBe("PRELUATA_MANUAL");
    expect(row.rows[0]?.escalation_reason_code).toBe("manual_takeover");
    expect(row.rows[0]?.escalation_requested_at).toEqual(row.rows[0]?.human_takeover_at);
    expect(row.rows[0]!.human_takeover_at.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    expect(row.rows[0]!.human_takeover_at.getTime()).toBeLessThanOrEqual(finishedAt.getTime());
  });

  test("manual takeover preserves an existing escalation reason and request time", async () => {
    const { conversationId } = await seedConversation();
    const requestedAt = new Date("2026-10-15T09:00:00.000Z");
    await pool.query(
      `UPDATE conversations
       SET state = 'NEEDS_OPERATOR', escalation_reason_code = 'context_has_attachments',
           escalation_requested_at = $2
       WHERE id = $1`,
      [conversationId, requestedAt],
    );
    const takeover = createManualTakeoverService(pool);
    await takeover.takeOverConversation(
      conversationId,
      new Date("2026-11-01T12:00:00.000Z"),
      "dashboard",
    );

    const row = await pool.query<{
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [conversationId],
    );
    expect(row.rows[0]).toMatchObject({
      escalation_reason_code: "context_has_attachments",
      escalation_requested_at: requestedAt,
    });
    expect(row.rows[0]!.human_takeover_at.getTime()).toBeGreaterThanOrEqual(
      row.rows[0]!.escalation_requested_at.getTime(),
    );
  });

  test("a delayed provider observation starts a zero-duration takeover cycle", async () => {
    const { conversationId } = await seedConversation();
    const requestedAt = new Date("2026-10-30T12:00:00.000Z");
    const observedAt = new Date("2026-10-30T11:00:00.000Z");
    await pool.query(
      `UPDATE conversations
       SET state = 'NEEDS_OPERATOR', escalation_reason_code = 'ai_handoff',
           escalation_requested_at = $2
       WHERE id = $1`,
      [conversationId, requestedAt],
    );
    const event = { ...observation("manual-delayed-provider-mid"), observedAt };
    const takeover = createManualTakeoverService(pool);

    await expect(takeover.observeOutboundMessage(event)).resolves.toBe("manual");

    const conversation = await pool.query<{
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [conversationId],
    );
    const message = await pool.query<{ occurred_at: Date }>(
      "SELECT occurred_at FROM messages WHERE provider_message_id = $1",
      [event.providerMessageId],
    );
    expect(conversation.rows[0]).toEqual({
      state: "PRELUATA_MANUAL",
      escalation_reason_code: "manual_takeover",
      escalation_requested_at: observedAt,
      human_takeover_at: observedAt,
    });
    expect(message.rows[0]?.occurred_at).toEqual(observedAt);
  });

  test("a provider takeover after escalation preserves its reason and request time", async () => {
    const { conversationId } = await seedConversation();
    const requestedAt = new Date("2026-10-30T09:00:00.000Z");
    const observedAt = new Date("2026-10-30T10:00:00.000Z");
    await pool.query(
      `UPDATE conversations
       SET state = 'NEEDS_OPERATOR', escalation_reason_code = 'context_has_attachments',
           escalation_requested_at = $2
       WHERE id = $1`,
      [conversationId, requestedAt],
    );
    const event = { ...observation("manual-current-provider-mid"), observedAt };
    const takeover = createManualTakeoverService(pool);

    await expect(takeover.observeOutboundMessage(event)).resolves.toBe("manual");

    const conversation = await pool.query<{
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [conversationId],
    );
    expect(conversation.rows[0]).toEqual({
      escalation_reason_code: "context_has_attachments",
      escalation_requested_at: requestedAt,
      human_takeover_at: observedAt,
    });
  });

  test("distinct provider observations preserve the first manual takeover timestamp", async () => {
    const { conversationId } = await seedConversation();
    const firstAt = new Date("2026-10-18T12:00:00.000Z");
    const secondAt = new Date("2026-10-18T12:30:00.000Z");
    const takeover = createManualTakeoverService(pool);

    await expect(
      takeover.observeOutboundMessage({
        ...observation("manual-first-distinct-mid"),
        observedAt: firstAt,
      }),
    ).resolves.toBe("manual");
    await expect(
      takeover.observeOutboundMessage({
        ...observation("manual-second-distinct-mid"),
        observedAt: secondAt,
      }),
    ).resolves.toBe("manual");

    const conversation = await pool.query<{
      state: string;
      manual_pause_until: Date;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT state, manual_pause_until, escalation_reason_code,
              escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [conversationId],
    );
    const messages = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM messages WHERE conversation_id = $1",
      [conversationId],
    );
    const audits = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM audit_log
       WHERE action = 'manual_takeover' AND entity_id = $1`,
      [conversationId],
    );
    expect(conversation.rows[0]).toEqual({
      state: "PRELUATA_MANUAL",
      manual_pause_until: new Date("2026-10-18T13:30:00.000Z"),
      escalation_reason_code: "manual_takeover",
      escalation_requested_at: firstAt,
      human_takeover_at: firstAt,
    });
    expect(messages.rows[0]?.count).toBe(2);
    expect(audits.rows[0]?.count).toBe(2);
  });

  test("provider takeover after resume starts a fresh cycle", async () => {
    const { conversationId } = await seedConversation();
    const firstAt = new Date("2026-10-18T12:00:00.000Z");
    const secondAt = new Date("2026-10-19T12:00:00.000Z");
    const takeover = createManualTakeoverService(pool);
    const control = createConversationControl(pool);

    await takeover.observeOutboundMessage({
      ...observation("manual-cycle-first-mid"),
      observedAt: firstAt,
    });
    await control.resume(conversationId, "owner");
    await takeover.observeOutboundMessage({
      ...observation("manual-cycle-second-mid"),
      observedAt: secondAt,
    });

    const conversation = await pool.query<{
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [conversationId],
    );
    expect(conversation.rows[0]).toEqual({
      state: "PRELUATA_MANUAL",
      escalation_reason_code: "manual_takeover",
      escalation_requested_at: secondAt,
      human_takeover_at: secondAt,
    });
  });

  test("dashboard takeover after resume starts a fresh cycle", async () => {
    const { conversationId } = await seedConversation();
    const takeover = createManualTakeoverService(pool);
    const control = createConversationControl(pool);

    await takeover.takeOverConversation(
      conversationId,
      new Date("2026-10-19T12:00:00.000Z"),
      "dashboard",
    );
    const first = await pool.query<{ escalation_requested_at: Date }>(
      "SELECT escalation_requested_at FROM conversations WHERE id = $1",
      [conversationId],
    );
    await control.resume(conversationId, "owner");
    const startedAt = new Date();
    await takeover.takeOverConversation(
      conversationId,
      new Date("2026-10-20T12:00:00.000Z"),
      "dashboard",
    );
    const finishedAt = new Date();

    const conversation = await pool.query<{
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date;
    }>(
      `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [conversationId],
    );
    expect(conversation.rows[0]?.state).toBe("PRELUATA_MANUAL");
    expect(conversation.rows[0]?.escalation_reason_code).toBe("manual_takeover");
    expect(conversation.rows[0]?.escalation_requested_at).toEqual(
      conversation.rows[0]?.human_takeover_at,
    );
    expect(conversation.rows[0]!.escalation_requested_at.getTime()).toBeGreaterThan(
      first.rows[0]!.escalation_requested_at.getTime(),
    );
    expect(conversation.rows[0]!.human_takeover_at.getTime()).toBeGreaterThanOrEqual(
      startedAt.getTime(),
    );
    expect(conversation.rows[0]!.human_takeover_at.getTime()).toBeLessThanOrEqual(
      finishedAt.getTime(),
    );
  });

  test("known_provider_message_id_is_own_and_does_not_take_over", async () => {
    const { conversationId, replyId } = await seedConversation();
    const target = await pool.query<{ id: string }>(
      `INSERT INTO messages
         (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
       VALUES ($1, 'inbound', 'sendpulse', 'instagram', 'known-target-mid', 'Inbound target', now())
       RETURNING id`,
      [conversationId],
    );
    await pool.query(
      `UPDATE outbound_replies
       SET status = 'sent', provider_message_id = 'known-mid-1', effect_key = $2
       WHERE id = $1`,
      [replyId, `follow-up:${target.rows[0]!.id}:1`],
    );
    const takeover = createManualTakeoverService(pool);

    await expect(
      takeover.observeOutboundMessage(observation("known-mid-1")),
    ).resolves.toBe("own");

    const conversation = await pool.query<{ state: string }>(
      "SELECT state FROM conversations WHERE id = $1",
      [conversationId],
    );
    expect(conversation.rows[0]?.state).toBe("AI_ACTIVE");
    const ownMessage = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM messages
       WHERE provider = 'sendpulse' AND provider_message_id = 'known-mid-1'`,
    );
    expect(ownMessage.rows[0]?.count).toBe(0);
  });

  test("persists a manual outbound observation once when replayed", async () => {
    const { conversationId } = await seedConversation();
    const takeover = createManualTakeoverService(pool);
    const event: OutboundObservation = {
      ...observation("manual-mid-idempotent"),
      text: "Mesaj operator pentru ana@example.md",
      payload: { email: "ana@example.md" },
    };

    await expect(takeover.observeOutboundMessage(event)).resolves.toBe("manual");
    await expect(takeover.observeOutboundMessage(event)).resolves.toBe("manual");

    const rows = await pool.query<{
      count: number;
      direction: string;
      body: string;
      raw_payload: unknown;
    }>(
      `SELECT COUNT(*)::int AS count,
              MIN(direction) AS direction,
              MIN(body) AS body,
              MIN(raw_payload::text) AS raw_payload
       FROM messages
       WHERE conversation_id = $1
         AND provider = 'sendpulse'
         AND provider_message_id = 'manual-mid-idempotent'`,
      [conversationId],
    );
    expect(rows.rows[0]).toMatchObject({
      count: 1,
      direction: "outbound",
    });
    expect(rows.rows[0]?.body).toContain("[redacted-email]");
    expect(rows.rows[0]?.raw_payload).not.toContain("ana@example.md");
    const audits = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM audit_log
       WHERE action = 'manual_takeover'
         AND entity_type = 'conversation'
         AND entity_id = $1`,
      [conversationId],
    );
    expect(audits.rows[0]?.count).toBe(1);
    const auditDetails = await pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_log
       WHERE action = 'manual_takeover'
         AND entity_type = 'conversation'
         AND entity_id = $1`,
      [conversationId],
    );
    expect(auditDetails.rows[0]?.details).toMatchObject({
      observationMessageId: expect.any(String),
    });
    expect(JSON.stringify(auditDetails.rows[0]?.details)).not.toContain(
      "ana@example.md",
    );
    expect(JSON.stringify(auditDetails.rows[0]?.details)).not.toContain(
      "contact-instagram-demo",
    );
  });

  test("enqueues one reconciliation job atomically for a new observation", async () => {
    const { conversationId } = await seedConversation();
    const takeover = createManualTakeoverService(pool, {
      reconcileOutboundEchoes: true,
    });
    const event = observation("manual-mid-reconcile");

    await expect(takeover.observeOutboundMessage(event)).resolves.toBe("manual");
    await expect(takeover.observeOutboundMessage(event)).resolves.toBe("manual");

    const message = await pool.query<{ id: string; raw_payload: Record<string, unknown> }>(
      `SELECT id, raw_payload FROM messages
       WHERE provider = 'sendpulse' AND provider_message_id = $1`,
      [event.providerMessageId],
    );
    expect(message.rows[0]?.raw_payload).toMatchObject({
      providerContactId: event.providerContactId,
    });
    const jobs = await pool.query<{
      count: number;
      job_type: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT COUNT(*)::int AS count,
              MIN(job_type) AS job_type,
              MIN(payload::text)::jsonb AS payload
       FROM jobs
       WHERE effect_key = $1`,
      [`reconcile-outbound-echo:${message.rows[0]!.id}`],
    );
    expect(jobs.rows[0]).toEqual({
      count: 1,
      job_type: "RECONCILE_OUTBOUND_ECHO",
      payload: { messageId: message.rows[0]!.id },
    });
    const audits = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM audit_log
       WHERE action = 'manual_takeover'
         AND entity_type = 'conversation'
         AND entity_id = $1`,
      [conversationId],
    );
    expect(audits.rows[0]?.count).toBe(1);
  });

  test("does not persist an unlinked outbound observation or create a conversation", async () => {
    const takeover = createManualTakeoverService(pool);

    await expect(
      takeover.observeOutboundMessage({
        ...observation("unlinked-mid-1"),
        providerContactId: "unlinked-contact",
      }),
    ).resolves.toBe("manual");

    const counts = await pool.query<{ conversations: number; messages: number }>(
      `SELECT (SELECT COUNT(*)::int FROM conversations) AS conversations,
              (SELECT COUNT(*)::int FROM messages) AS messages`,
    );
    expect(counts.rows[0]).toEqual({ conversations: 0, messages: 0 });
  });
});
