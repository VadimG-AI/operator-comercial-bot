import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import type { SendPulseConversationReader } from "../../src/channels/sendpulse/historyClient.js";
import { createManualTakeoverService } from "../../src/control/manualTakeover.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import type { OutboundObservation } from "../../src/domain/types.js";
import { createReconcileOutboundEchoJobHandler } from "../../src/workers/reconcileOutboundEchoJob.js";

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

type Scenario = {
  conversationId: string;
  replyId: string;
  metaId: string;
  sendPulseId: string;
  observedAt: Date;
};

async function seedScenario(): Promise<Scenario> {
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
     VALUES ($1, 'contact-instagram-demo', 'Răspuns AI', 'instagram', 'sent', $2)
     RETURNING id`,
    [conversation.rows[0]!.id, `reply:${conversation.rows[0]!.id}`],
  );
  const sendPulseId = `sendpulse-${conversation.rows[0]!.id}`;
  await pool.query(
    `UPDATE outbound_replies
     SET provider_message_id = $2
     WHERE id = $1`,
    [reply.rows[0]!.id, sendPulseId],
  );
  return {
    conversationId: conversation.rows[0]!.id,
    replyId: reply.rows[0]!.id,
    metaId: `meta-${conversation.rows[0]!.id}`,
    sendPulseId,
    observedAt: new Date("2026-10-28T12:00:00.000Z"),
  };
}

function observation(scenario: Scenario): OutboundObservation {
  return {
    kind: "outbound_observation",
    provider: "sendpulse",
    botId: "bot-instagram-demo",
    channel: "instagram",
    providerContactId: "contact-instagram-demo",
    providerMessageId: scenario.metaId,
    text: "Răspuns AI",
    observedAt: scenario.observedAt,
    payload: {},
  };
}

function echoReader(scenario: Scenario): SendPulseConversationReader {
  return {
    async getConversationHistory(contactId) {
      expect(contactId).toBe("contact-instagram-demo");
      return {
        complete: false,
        messages: [
          {
            id: scenario.sendPulseId,
            providerMessageId: scenario.metaId,
            occurredAt: scenario.observedAt,
            direction: "outbound",
            hasAttachments: false,
          },
        ],
      };
    },
  };
}

async function observeAndFindMessage(scenario: Scenario): Promise<string> {
  const takeover = createManualTakeoverService(pool, {
    reconcileOutboundEchoes: true,
  });
  await expect(
    takeover.observeOutboundMessage(observation(scenario)),
  ).resolves.toBe("manual");
  const result = await pool.query<{ id: string }>(
    `SELECT id FROM messages
     WHERE conversation_id = $1 AND provider = 'sendpulse'
       AND provider_message_id = $2`,
    [scenario.conversationId, scenario.metaId],
  );
  return result.rows[0]!.id;
}

function job(messageId: string) {
  return {
    jobType: "RECONCILE_OUTBOUND_ECHO",
    payload: { messageId },
  } as never;
}

async function setPreviousState(
  scenario: Scenario,
  previousState: "NEEDS_OPERATOR" | "CLOSED" | "PRELUATA_MANUAL",
): Promise<void> {
  if (previousState === "CLOSED") {
    await pool.query("UPDATE conversations SET state = $2 WHERE id = $1", [
      scenario.conversationId,
      previousState,
    ]);
    return;
  }

  const requestedAt = new Date(scenario.observedAt.getTime() - 60_000);
  await pool.query(
    `UPDATE conversations
     SET state = $2,
         escalation_reason_code = $3,
         escalation_requested_at = $4,
         human_takeover_at = $5
     WHERE id = $1`,
    [
      scenario.conversationId,
      previousState,
      previousState === "NEEDS_OPERATOR"
        ? "test_previous_needs_operator"
        : "test_previous_manual_takeover",
      requestedAt,
      previousState === "PRELUATA_MANUAL" ? requestedAt : null,
    ],
  );
}

describe("reconcile outbound echo", () => {
  test.each(["NEEDS_OPERATOR", "CLOSED", "PRELUATA_MANUAL"])("never activates a previously %s conversation", async (previousState) => {
    const scenario = await seedScenario();
    await setPreviousState(
      scenario,
      previousState as "NEEDS_OPERATOR" | "CLOSED" | "PRELUATA_MANUAL",
    );
    const messageId = await observeAndFindMessage(scenario);
    await createReconcileOutboundEchoJobHandler(pool, echoReader(scenario))(job(messageId));
    const state = await pool.query("SELECT state FROM conversations WHERE id = $1", [scenario.conversationId]);
    expect(state.rows[0].state).not.toBe("AI_ACTIVE");
  });
  test("verifies Meta identity against the SendPulse receipt and resumes its own pause", async () => {
    const scenario = await seedScenario();
    const messageId = await observeAndFindMessage(scenario);
    const handler = createReconcileOutboundEchoJobHandler(
      pool,
      echoReader(scenario),
    );

    await expect(handler(job(messageId))).resolves.toBe(
      `outbound-echo:own:${messageId}`,
    );

    const state = await pool.query<{
      state: string;
      manual_pause_until: Date | null;
    }>(
      "SELECT state, manual_pause_until FROM conversations WHERE id = $1",
      [scenario.conversationId],
    );
    expect(state.rows[0]).toEqual({
      state: "AI_ACTIVE",
      manual_pause_until: null,
    });
    const message = await pool.query<{ raw_payload: Record<string, unknown> }>(
      "SELECT raw_payload FROM messages WHERE id = $1",
      [messageId],
    );
    expect(message.rows[0]?.raw_payload).toMatchObject({
      ownOutboundReplyId: scenario.replyId,
      receiptProviderMessageId: scenario.sendPulseId,
    });
    const audit = await pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_log
       WHERE action = 'own_outbound_echo_reconciled'
         AND entity_id = $1`,
      [scenario.conversationId],
    );
    expect(audit.rows[0]?.details).toEqual({
      ownReplyId: scenario.replyId,
      resumed: true,
      receiptIdentityVerified: true,
    });
  });

  test("keeps an outbound message manual when history has no exact identity match", async () => {
    const scenario = await seedScenario();
    const messageId = await observeAndFindMessage(scenario);
    const reader: SendPulseConversationReader = {
      async getConversationHistory() {
        return {
          complete: true,
          messages: [
            {
              id: "different-sendpulse-id",
              providerMessageId: "different-meta-id",
              occurredAt: scenario.observedAt,
              direction: "outbound",
              hasAttachments: false,
            },
          ],
        };
      },
    };
    const handler = createReconcileOutboundEchoJobHandler(pool, reader);

    await expect(handler(job(messageId))).resolves.toBe(
      `outbound-echo:manual:${messageId}`,
    );
    const state = await pool.query<{ state: string }>(
      "SELECT state FROM conversations WHERE id = $1",
      [scenario.conversationId],
    );
    expect(state.rows[0]?.state).toBe("PRELUATA_MANUAL");
  });

  test("preserves a later dashboard takeover", async () => {
    const scenario = await seedScenario();
    const messageId = await observeAndFindMessage(scenario);
    await createManualTakeoverService(pool).takeOverConversation(
      scenario.conversationId,
      new Date("2026-10-29T12:00:00.000Z"),
      "dashboard",
    );
    const handler = createReconcileOutboundEchoJobHandler(
      pool,
      echoReader(scenario),
    );

    await expect(handler(job(messageId))).resolves.toBe(
      `outbound-echo:own:${messageId}`,
    );
    const state = await pool.query<{ state: string; manual_pause_until: Date }>(
      "SELECT state, manual_pause_until FROM conversations WHERE id = $1",
      [scenario.conversationId],
    );
    expect(state.rows[0]).toEqual({
      state: "PRELUATA_MANUAL",
      manual_pause_until: new Date("2026-10-29T12:00:00.000Z"),
    });
    const audit = await pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_log
       WHERE action = 'own_outbound_echo_reconciled'
         AND entity_id = $1`,
      [scenario.conversationId],
    );
    expect(audit.rows[0]?.details).toMatchObject({ resumed: false });
  });

  test("preserves manual pause when a later message exists in the conversation", async () => {
    const scenario = await seedScenario();
    const messageId = await observeAndFindMessage(scenario);
    await pool.query(
      `INSERT INTO messages
         (conversation_id, direction, provider, channel, provider_message_id,
          body, occurred_at, raw_payload)
       VALUES ($1, 'inbound', 'sendpulse', 'legacy', 'later-message', 'Later', $2, '{}'::jsonb)`,
      [
        scenario.conversationId,
        new Date("2026-10-28T12:01:00.000Z"),
      ],
    );
    const handler = createReconcileOutboundEchoJobHandler(
      pool,
      echoReader(scenario),
    );

    await expect(handler(job(messageId))).resolves.toBe(
      `outbound-echo:own:${messageId}`,
    );
    const state = await pool.query<{ state: string }>(
      "SELECT state FROM conversations WHERE id = $1",
      [scenario.conversationId],
    );
    expect(state.rows[0]?.state).toBe("PRELUATA_MANUAL");
  });

  test("throws the retryable history error when the API is unavailable", async () => {
    const scenario = await seedScenario();
    const messageId = await observeAndFindMessage(scenario);
    const handler = createReconcileOutboundEchoJobHandler(pool, {
      async getConversationHistory() {
        return undefined;
      },
    });

    await expect(handler(job(messageId))).rejects.toThrow(
      "outbound_history_unavailable",
    );
  });

  test("is idempotent and does not resume after a later manual intervention", async () => {
    const scenario = await seedScenario();
    const messageId = await observeAndFindMessage(scenario);
    const handler = createReconcileOutboundEchoJobHandler(
      pool,
      echoReader(scenario),
    );

    await expect(handler(job(messageId))).resolves.toBe(
      `outbound-echo:own:${messageId}`,
    );
    await createManualTakeoverService(pool).takeOverConversation(
      scenario.conversationId,
      new Date("2026-10-29T12:00:00.000Z"),
      "dashboard",
    );
    await expect(handler(job(messageId))).resolves.toBe(
      `outbound-echo:own:${messageId}`,
    );

    const state = await pool.query<{ state: string }>(
      "SELECT state FROM conversations WHERE id = $1",
      [scenario.conversationId],
    );
    expect(state.rows[0]?.state).toBe("PRELUATA_MANUAL");
    const audits = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM audit_log
       WHERE action = 'own_outbound_echo_reconciled'
         AND entity_id = $1`,
      [scenario.conversationId],
    );
    expect(audits.rows[0]?.count).toBe(1);
  });
});
