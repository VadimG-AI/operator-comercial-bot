import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import {
  createOutboundService,
  createPostgresOutboundReplyStore,
} from "../../src/channels/sendpulse/outboundService.js";
import { publishRuntimeKnowledgeVersion } from "../../src/control/knowledgeVersionGuard.js";
import { createEventRepository } from "../../src/db/eventRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const currentVersion = "a".repeat(64);

beforeAll(async () => runMigrations(pool));
beforeEach(async () => {
  await pool.query(
    "TRUNCATE TABLE audit_log, jobs, outbound_replies, shadow_reviews, messages, conversations, contacts CASCADE",
  );
  await pool.query("UPDATE runtime_switches SET enabled = true WHERE key = 'AI_RASPUNDE'");
  await publishRuntimeKnowledgeVersion(pool, currentVersion);
});
afterAll(async () => pool.end());

async function seedApprovedReply(
  version = currentVersion,
  route: { provider?: string; channel?: string; recipientId?: string } = {},
): Promise<string> {
  const provider = route.provider ?? "sendpulse";
  const channel = route.channel ?? "legacy";
  const recipientId = route.recipientId ?? "sendpulse-contact";
  const contact = await pool.query<{ id: string }>(
    "INSERT INTO contacts DEFAULT VALUES RETURNING id",
  );
  const conversation = await pool.query<{ id: string }>(
    "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
    [contact.rows[0]!.id],
  );
  const inbound = await pool.query<{ id: string }>(
    `INSERT INTO messages
       (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
     VALUES ($1, 'inbound', $2, $3, $4, 'Care este prețul?', now()) RETURNING id`,
    [conversation.rows[0]!.id, provider, channel, `outbound-test-${crypto.randomUUID()}`],
  );
  const review = await pool.query<{ id: string }>(
    `INSERT INTO shadow_reviews
       (conversation_id, inbound_message_id, model, prompt_version, proposed_reply,
        decision, source_ids, safety_decision, order_draft, input_tokens,
        output_tokens, total_tokens, hard_failure, knowledge_version)
     VALUES ($1, $2, 'test', 'test', 'Răspuns privat', '{}', '[]', '{}', '{}',
             0, 0, 0, false, $3) RETURNING id`,
    [conversation.rows[0]!.id, inbound.rows[0]!.id, version],
  );
  const reply = await pool.query<{ id: string }>(
    `INSERT INTO outbound_replies
       (conversation_id, recipient_id, body, effect_key, status, channel,
        approved_at, knowledge_version)
     VALUES ($1, $2, 'Răspuns privat', $3, 'approved', $4, now(), $5)
     RETURNING id`,
    [
      conversation.rows[0]!.id,
      recipientId,
      `shadow-review-reply:${review.rows[0]!.id}`,
      channel,
      version,
    ],
  );
  return reply.rows[0]!.id;
}

describe("PostgreSQL outbound knowledge guard", () => {
  test("claims a fresh approved draft normally", async () => {
    const replyId = await seedApprovedReply();
    const sendText = vi.fn(async () => ({ providerMessageId: "fresh-receipt" }));
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText },
      contextGuard: async () => ({ allowed: true }),
    });

    await expect(service.sendPreparedReply(replyId)).resolves.toBe("sent");
    expect(sendText).toHaveBeenCalledOnce();
  });

  test("routes a persisted Instagram reply through only the Instagram client and guard", async () => {
    const replyId = await seedApprovedReply(currentVersion, {
      provider: "meta",
      channel: "instagram",
      recipientId: "instagram-igsid",
    });
    const sendPulseSend = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const metaSend = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const instagramSend = vi.fn(async () => ({ providerMessageId: "instagram-receipt" }));
    const sendPulseGuard = vi.fn(async () => ({ allowed: true as const }));
    const metaGuard = vi.fn(async () => ({ allowed: true as const }));
    const instagramGuard = vi.fn(async () => ({ allowed: true as const }));
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText: sendPulseSend },
      contextGuard: sendPulseGuard,
      metaClient: { sendText: metaSend },
      metaContextGuard: metaGuard,
      instagramClient: { sendText: instagramSend },
      instagramContextGuard: instagramGuard,
    });

    await expect(service.sendPreparedReply(replyId)).resolves.toBe("sent");
    expect(instagramGuard).toHaveBeenCalledOnce();
    expect(instagramSend).toHaveBeenCalledOnce();
    expect(sendPulseGuard).not.toHaveBeenCalled();
    expect(sendPulseSend).not.toHaveBeenCalled();
    expect(metaGuard).not.toHaveBeenCalled();
    expect(metaSend).not.toHaveBeenCalled();
  });

  test("stale approved text is suppressed at claim before provider access", async () => {
    const replyId = await seedApprovedReply("f".repeat(64));
    const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText },
      contextGuard: async () => ({ allowed: true }),
    });

    await expect(service.sendPreparedReply(replyId)).resolves.toBe("suppressed");

    expect(sendText).not.toHaveBeenCalled();
    const state = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM outbound_replies WHERE id=$1",
      [replyId],
    );
    expect(state.rows[0]).toEqual({ status: "suppressed", last_error_code: "knowledge_changed" });
  });

  test("the final send fence suppresses after history I/O and schedules one replacement", async () => {
    const replyId = await seedApprovedReply();
    const replacementVersion = "b".repeat(64);
    const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText },
      contextGuard: async () => {
        await publishRuntimeKnowledgeVersion(pool, replacementVersion);
        return { allowed: true };
      },
    });

    await expect(service.sendPreparedReply(replyId)).resolves.toBe("suppressed");
    expect(sendText).not.toHaveBeenCalled();
    const state = await pool.query<{ status: string; last_error_code: string; conversation_state: string }>(
      `SELECT reply.status, reply.last_error_code, conversation.state AS conversation_state
       FROM outbound_replies AS reply
       JOIN conversations AS conversation ON conversation.id=reply.conversation_id
       WHERE reply.id=$1`,
      [replyId],
    );
    expect(state.rows[0]).toEqual({
      status: "suppressed",
      last_error_code: "knowledge_changed",
      conversation_state: "AI_ACTIVE",
    });
    const replacement = await pool.query<{ knowledge_version: string; status: string; count: number }>(
      `SELECT attempt.knowledge_version, attempt.status,
              (SELECT count(*)::int FROM jobs
               WHERE job_type='GENERATE_SHADOW_REVIEW'
                 AND payload->>'replacementKnowledgeVersion'=$2) AS count
       FROM knowledge_replacement_attempts AS attempt
       JOIN outbound_replies AS reply ON reply.conversation_id=attempt.conversation_id
       WHERE reply.id=$1`,
      [replyId, replacementVersion],
    );
    expect(replacement.rows).toEqual([
      { knowledge_version: replacementVersion, status: "scheduled", count: 1 },
    ]);
  });

  test("the final fence suppresses an exact-identity pending inbound without escalation", async () => {
    const replyId = await seedApprovedReply(currentVersion, {
      provider: "meta",
      channel: "messenger",
      recipientId: "meta-contact-fence",
    });
    const target = await pool.query<{ conversation_id: string; contact_id: string }>(
      `SELECT reply.conversation_id, conversation.contact_id
       FROM outbound_replies AS reply
       JOIN conversations AS conversation ON conversation.id=reply.conversation_id
       WHERE reply.id=$1`,
      [replyId],
    );
    const conversation = target.rows[0]!;
    const providerContactId = `meta-contact-${crypto.randomUUID()}`;
    await pool.query(
      `INSERT INTO provider_links (provider, channel, external_id, contact_id, conversation_id)
       VALUES ('meta', 'messenger', $1, $2, $3)`,
      [providerContactId, conversation.contact_id, conversation.conversation_id],
    );
    const events = createEventRepository(pool);
    const accepted = await events.ingestEvent({
      provider: "meta",
      providerEventId: `pending-${crypto.randomUUID()}`,
      eventType: "message.inbound",
      occurredAt: new Date(Date.now() + 60_000),
      payload: {
        channel: "messenger",
        providerContactId,
        direction: "inbound",
        text: "Mesaj inbound încă neprocesat",
      },
    });
    expect(accepted).toBe("accepted");

    const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText },
      contextGuard: async () => ({ allowed: true }),
      metaClient: { sendText },
      metaContextGuard: async () => ({ allowed: true }),
    });

    await expect(service.sendPreparedReply(replyId)).resolves.toBe("suppressed");
    expect(sendText).not.toHaveBeenCalled();
    const state = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM outbound_replies WHERE id=$1",
      [replyId],
    );
    expect(state.rows[0]).toEqual({ status: "suppressed", last_error_code: "context_changed" });
    const handoffCount = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM operator_handoffs",
    );
    expect(handoffCount.rows[0]?.count).toBe(0);
  });

  test("pending events from another channel or contact do not block the reply", async () => {
    const replyId = await seedApprovedReply(currentVersion, {
      provider: "meta",
      channel: "messenger",
      recipientId: "meta-contact-isolation",
    });
    const target = await pool.query<{ conversation_id: string; contact_id: string }>(
      `SELECT reply.conversation_id, conversation.contact_id
       FROM outbound_replies AS reply
       JOIN conversations AS conversation ON conversation.id=reply.conversation_id
       WHERE reply.id=$1`,
      [replyId],
    );
    const conversation = target.rows[0]!;
    const sharedTextualId = `shared-contact-${crypto.randomUUID()}`;
    await pool.query(
      `INSERT INTO provider_links (provider, channel, external_id, contact_id, conversation_id)
       VALUES ('meta', 'messenger', $1, $2, $3),
              ('meta', 'instagram', $1, $4, $5)`,
      [
        sharedTextualId,
        conversation.contact_id,
        conversation.conversation_id,
        (await pool.query<{ id: string }>("INSERT INTO contacts DEFAULT VALUES RETURNING id")).rows[0]!.id,
        (await pool.query<{ id: string }>("INSERT INTO conversations DEFAULT VALUES RETURNING id")).rows[0]!.id,
      ],
    );

    const otherContact = await pool.query<{ id: string }>(
      "INSERT INTO contacts DEFAULT VALUES RETURNING id",
    );
    const otherConversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
      [otherContact.rows[0]!.id],
    );
    const otherProviderContactId = `different-contact-${crypto.randomUUID()}`;
    await pool.query(
      `INSERT INTO provider_links (provider, channel, external_id, contact_id, conversation_id)
       VALUES ('meta', 'messenger', $1, $2, $3)`,
      [otherProviderContactId, otherContact.rows[0]!.id, otherConversation.rows[0]!.id],
    );

    const events = createEventRepository(pool);
    const occurredAt = new Date(Date.now() + 60_000);
    await events.ingestEvent({
      provider: "meta",
      providerEventId: `other-channel-${crypto.randomUUID()}`,
      eventType: "message.inbound",
      occurredAt,
      payload: {
        channel: "instagram",
        providerContactId: sharedTextualId,
        direction: "inbound",
        text: "Eveniment pe celălalt canal",
      },
    });
    await events.ingestEvent({
      provider: "meta",
      providerEventId: `other-contact-${crypto.randomUUID()}`,
      eventType: "message.inbound",
      occurredAt,
      payload: {
        channel: "messenger",
        providerContactId: otherProviderContactId,
        direction: "inbound",
        text: "Eveniment de la alt contact",
      },
    });

    const sendText = vi.fn(async () => ({ providerMessageId: "allowed-receipt" }));
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText },
      contextGuard: async () => ({ allowed: true }),
      metaClient: { sendText },
      metaContextGuard: async () => ({ allowed: true }),
    });

    await expect(service.sendPreparedReply(replyId)).resolves.toBe("sent");
    expect(sendText).toHaveBeenCalledOnce();
    const handoffCount = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM operator_handoffs",
    );
    expect(handoffCount.rows[0]?.count).toBe(0);
  });

  test("missing singleton at final send fence fails closed and releases sending status", async () => {
    const replyId = await seedApprovedReply();
    const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText },
      contextGuard: async () => {
        await pool.query("DELETE FROM runtime_knowledge_state WHERE singleton_key=1");
        return { allowed: true };
      },
    });

    await expect(service.sendPreparedReply(replyId)).resolves.toBe("retry");
    expect(sendText).not.toHaveBeenCalled();
    const state = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM outbound_replies WHERE id=$1",
      [replyId],
    );
    expect(state.rows[0]).toEqual({ status: "retry", last_error_code: "knowledge_unavailable" });
  });
});

describe("pre-send block is visible to the operator (audit G-3, 2026-11-10)", () => {
  test("an escalated pre-send block creates exactly one operator card for the reply", async () => {
    const replyId = await seedApprovedReply();
    const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText },
      contextGuard: async () => ({ allowed: false, reason: "context_has_attachments" }),
    });

    await expect(service.sendPreparedReply(replyId)).resolves.toBe("suppressed");
    expect(sendText).not.toHaveBeenCalled();
    const cards = await pool.query<{
      source_reply_id: string;
      reason_code: string;
      recommended_action_code: string;
      status: string;
      state: string;
    }>(
      `SELECT handoff.source_reply_id, handoff.reason_code, handoff.recommended_action_code,
              handoff.status, conversation.state
       FROM operator_handoffs AS handoff
       JOIN conversations AS conversation ON conversation.id = handoff.conversation_id`,
    );
    expect(cards.rows).toEqual([{
      source_reply_id: replyId,
      reason_code: "context_has_attachments",
      recommended_action_code: "review_attachment_and_reply",
      status: "open",
      state: "NEEDS_OPERATOR",
    }]);
  });

  test("no card when a human already owns the conversation", async () => {
    const replyId = await seedApprovedReply();
    await pool.query(
      `UPDATE conversations SET state = 'PRELUATA_MANUAL', human_takeover_at = now(),
         escalation_reason_code = 'human_request', escalation_requested_at = now()
       WHERE id = (SELECT conversation_id FROM outbound_replies WHERE id = $1)`,
      [replyId],
    );
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText: vi.fn() },
      contextGuard: async () => ({ allowed: false, reason: "context_has_attachments" }),
    });

    await service.sendPreparedReply(replyId);
    const cards = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM operator_handoffs");
    expect(cards.rows[0]?.count).toBe(0);
  });
});
