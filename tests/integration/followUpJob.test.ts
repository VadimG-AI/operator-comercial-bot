import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { loadRuntimeKnowledge } from "../../src/ai/runtimeKnowledge.js";
import type { SellerV3Client, SellerV3Decision } from "../../src/ai/sellerV3.js";
import {
  createOutboundService,
  createPostgresOutboundReplyStore,
} from "../../src/channels/sendpulse/outboundService.js";
import { publishRuntimeKnowledgeVersion } from "../../src/control/knowledgeVersionGuard.js";
import { createEventRepository } from "../../src/db/eventRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import type { JobRecord } from "../../src/queue/types.js";
import { createFollowUpJobHandler } from "../../src/workers/followUpJob.js";
import { createProcessEventJobHandler } from "../../src/workers/processEventJob.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const events = createEventRepository(pool);
const knowledge = loadRuntimeKnowledge(process.cwd());
const CURRENT_TEST_VERSION = "a".repeat(64);

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await publishRuntimeKnowledgeVersion(pool, CURRENT_TEST_VERSION);
});

afterAll(async () => {
  await pool.end();
});

async function ingest(
  contactId: string,
  text: string,
  occurredAt: Date,
  channel: "messenger" | "instagram" = "messenger",
): Promise<string> {
  const mid = `m_${randomUUID()}`;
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
      hasAttachments: false,
      pageId: "111",
      raw: {},
    },
  });
  const stored = await pool.query<{ id: string }>(
    "SELECT id FROM inbound_events WHERE provider = 'meta' AND provider_event_id = $1",
    [`111:${channel}:${mid}`],
  );
  await createProcessEventJobHandler(pool, { shadowEnabled: false })({
    jobType: "PROCESS_EVENT",
    payload: { inboundEventId: stored.rows[0]!.id },
  } as unknown as JobRecord);
  const message = await pool.query<{ id: string; conversation_id: string }>(
    "SELECT id, conversation_id FROM messages WHERE provider_message_id = $1",
    [mid],
  );
  return message.rows[0]!.id;
}

async function markAnswered(inboundId: string, at: Date): Promise<void> {
  await pool.query(
    `INSERT INTO outbound_replies
       (conversation_id, recipient_id, body, channel, effect_key, status, sent_at)
     SELECT conversation_id, 'psid', 'Prețul este: …', channel, $2, 'sent', $3
     FROM messages WHERE id = $1`,
    [inboundId, `test-answer:${randomUUID()}`, at],
  );
}

async function persistStage(inboundId: string, stage: string): Promise<void> {
  await pool.query(
    `UPDATE conversations
     SET sales_stage=$2, sales_stage_source_message_id=$1, sales_stage_updated_at=now()
     WHERE id=(SELECT conversation_id FROM messages WHERE id=$1)`,
    [inboundId, stage],
  );
}

function job(inboundMessageId: string, step: 1 | 2): JobRecord {
  return { jobType: "FOLLOW_UP", payload: { inboundMessageId, step } } as unknown as JobRecord;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function handler(
  now: Date,
  knowledgeVersion = CURRENT_TEST_VERSION,
  sellerV3?: { client: SellerV3Client; playbook: string; catalog: [] },
  pageMessages?: (contactId: string) => Promise<never[]>,
  replyMode: "approval" | "live" = "approval",
) {
  const options = {
    pool,
    knowledge,
    enabled: async () => true,
    replyMode,
    knowledgeVersion,
    now: () => now,
    ...(sellerV3 === undefined ? {} : { sellerV3 }),
    ...(pageMessages === undefined ? {} : { pageMessages }),
  } as const;
  return createFollowUpJobHandler(options);
}

describe("follow-ups after the client goes silent", () => {
  test("persists inbound channel on follow-ups and returns it on PreparedReply", async () => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const inboundId = await ingest(
      `psid-${randomUUID()}`,
      "Cât costă ME1010?",
      start,
      "instagram",
    );
    await markAnswered(inboundId, new Date(start.getTime() + 60_000));
    const after2h = new Date(start.getTime() + 2 * 3600_000 + 60_000);

    await expect(handler(after2h)(job(inboundId, 1))).resolves.toContain(
      "follow-up:1:prepared:",
    );
    const prepared = await pool.query<{ id: string; channel: string }>(
      "SELECT id, channel FROM outbound_replies WHERE effect_key=$1",
      [`follow-up:${inboundId}:1`],
    );
    expect(prepared.rows[0]?.channel).toBe("instagram");
    await expect(
      createPostgresOutboundReplyStore(pool).claimReply(prepared.rows[0]!.id, false),
    ).resolves.toMatchObject({
      status: "claimed",
      reply: { channel: "instagram", provider: "meta", followUp: true },
    });
  });

  test("prepares the 2-hour follow-up for approval, then the 23-hour one only after the first was sent", async () => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const inboundId = await ingest(`psid-${randomUUID()}`, "Cât costă ME1010?", start);
    await markAnswered(inboundId, new Date(start.getTime() + 60_000));
    await persistStage(inboundId, "first_question");
    const after2h = new Date(start.getTime() + 2 * 3600_000 + 60_000);

    await expect(handler(after2h)(job(inboundId, 2))).resolves.toContain("skipped:first_not_sent");
    const receipt = await handler(after2h)(job(inboundId, 1));
    expect(receipt).toContain("follow-up:1:prepared:");

    const prepared = await pool.query<{
      id: string;
      status: string;
      body: string;
      knowledge_version: string;
    }>(
      "SELECT id, status, body, knowledge_version FROM outbound_replies WHERE effect_key = $1",
      [`follow-up:${inboundId}:1`],
    );
    expect(prepared.rows[0]).toMatchObject({
      status: "pending",
      knowledge_version: CURRENT_TEST_VERSION,
    });
    expect(prepared.rows[0]!.body).toContain("Revin privind");
    expect(prepared.rows[0]!.body).not.toMatch(/\d+\s*lei/u);
    await expect(handler(after2h)(job(inboundId, 1))).resolves.toContain("skipped:already_prepared");

    const claim = await createPostgresOutboundReplyStore(pool).claimReply(prepared.rows[0]!.id, false);
    expect(claim).toMatchObject({
      status: "claimed",
      reply: { followUp: true, provider: "meta", contextAnchor: { text: "Cât costă ME1010?" } },
    });

    await pool.query(
      "UPDATE outbound_replies SET status = 'sent', sent_at = now() WHERE id = $1",
      [prepared.rows[0]!.id],
    );
    await expect(handler(after2h)(job(inboundId, 2))).resolves.toContain("follow-up:2:prepared:");
  });

  test("follow-up generated with current knowledge is suppressed before send after a version change", async () => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const inboundId = await ingest(`psid-${randomUUID()}`, "Cât costă ME1010?", start);
    await markAnswered(inboundId, new Date(start.getTime() + 60_000));
    const after2h = new Date(start.getTime() + 2 * 3600_000 + 60_000);
    await handler(after2h)(job(inboundId, 1));
    const prepared = await pool.query<{ id: string; knowledge_version: string }>(
      "SELECT id, knowledge_version FROM outbound_replies WHERE effect_key=$1",
      [`follow-up:${inboundId}:1`],
    );
    expect(prepared.rows[0]?.knowledge_version).toBe(CURRENT_TEST_VERSION);
    await publishRuntimeKnowledgeVersion(pool, "b".repeat(64));
    const sendText = vi.fn(async () => ({ providerMessageId: "must-not-send" }));
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "live",
      store: createPostgresOutboundReplyStore(pool),
      client: { sendText },
      contextGuard: async () => ({ allowed: true }),
    });

    await expect(service.sendPreparedReply(prepared.rows[0]!.id)).resolves.toBe("suppressed");

    expect(sendText).not.toHaveBeenCalled();
    const state = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM outbound_replies WHERE id=$1",
      [prepared.rows[0]!.id],
    );
    expect(state.rows[0]).toEqual({ status: "suppressed", last_error_code: "knowledge_changed" });
  });

  test("does nothing when the client wrote again, nobody answered, or the client refused", async () => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const after2h = new Date(start.getTime() + 2 * 3600_000 + 60_000);

    const contact = `psid-${randomUUID()}`;
    const first = await ingest(contact, "Cât costă ME1010?", start);
    await markAnswered(first, new Date(start.getTime() + 60_000));
    await persistStage(first, "prices_already_given");
    await ingest(contact, "Mă mai gândesc", new Date(start.getTime() + 600_000));
    await expect(handler(after2h)(job(first, 1))).resolves.toContain("skipped:client_replied");

    const unanswered = await ingest(`psid-${randomUUID()}`, "Cât costă ME1010?", start);
    await persistStage(unanswered, "first_question");
    await expect(handler(after2h)(job(unanswered, 1))).resolves.toContain("skipped:unanswered");

    const refused = await ingest(`psid-${randomUUID()}`, "ME1010, nu doresc, mulțumesc", start);
    await markAnswered(refused, new Date(start.getTime() + 60_000));
    await persistStage(refused, "first_question");
    await expect(handler(after2h)(job(refused, 1))).resolves.toContain("skipped:declined");
  });

  test("stops outside the Meta messaging window", async () => {
    const start = new Date(Date.now() - 25 * 3600_000);
    const inboundId = await ingest(`psid-${randomUUID()}`, "Cât costă ME1010?", start);
    await markAnswered(inboundId, new Date(start.getTime() + 60_000));
    await persistStage(inboundId, "first_question");

    await expect(handler(new Date())(job(inboundId, 1))).resolves.toContain("skipped:window");
  });

  test("skips when someone from the page already followed up, but not because of our own reply", async () => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const after2h = new Date(start.getTime() + 2 * 3600_000 + 60_000);
    const inboundId = await ingest(`psid-${randomUUID()}`, "Cât costă ME1010?", start);
    await persistStage(inboundId, "choosing_quantity");
    const page = (texts: Array<[string, number]>) => async () =>
      texts.map(([id, minutes]) => ({
        id: `graph:${id}`,
        providerMessageId: id,
        text: "Желаете оформить заказ?",
        occurredAt: new Date(start.getTime() + minutes * 60_000),
        direction: "outbound" as const,
        hasAttachments: false,
      }));
    const withPage = (pageMessages: () => Promise<unknown[]>) =>
      createFollowUpJobHandler({
        pool,
        knowledge,
        enabled: async () => true,
        replyMode: "approval",
        now: () => after2h,
        pageMessages: pageMessages as never,
      });

    await expect(withPage(page([["m_auto", 0.05], ["m_operator_fu", 98]]))(job(inboundId, 1)))
      .resolves.toContain("skipped:followed_up_by_page");

    const ourMessageId = `m_ours_${randomUUID()}`;
    await pool.query(
      `INSERT INTO outbound_replies
         (conversation_id, recipient_id, body, channel, effect_key, status, sent_at, provider_message_id)
       SELECT conversation_id, 'psid', 'Prețul este', channel, $2, 'sent', $3, $4
       FROM messages WHERE id = $1`,
      [inboundId, `test-ours:${randomUUID()}`, new Date(start.getTime() + 30 * 60_000), ourMessageId],
    );
    await expect(withPage(page([["m_auto", 0.05], [ourMessageId, 30]]))(job(inboundId, 1)))
      .resolves.toContain("follow-up:1:prepared:");
  });

  test.each([
    "first_question",
    "prices_already_given",
    "choosing_quantity",
    "collecting_order_data",
    "postponed",
    "thanks_or_vague",
    "product_question",
    "general_question",
  ])("allows a follow-up when persisted stage is eligible: %s", async (stage) => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const inboundId = await ingest(`psid-${randomUUID()}`, "Cât costă ME1010?", start);
    await markAnswered(inboundId, new Date(start.getTime() + 60_000));
    await persistStage(inboundId, stage);

    await expect(handler(new Date(start.getTime() + 2 * 3600_000 + 60_000))(job(inboundId, 1)))
      .resolves.toContain("follow-up:1:prepared:");
  });

  test.each([
    "order_complete",
    "refused",
    "complaint_or_problem",
    "unclear",
  ])("skips before page history/model work for ineligible stage: %s", async (stage) => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const inboundId = await ingest(`psid-${randomUUID()}`, "Cât costă ME1010?", start);
    await markAnswered(inboundId, new Date(start.getTime() + 60_000));
    await persistStage(inboundId, stage);
    const decideV3 = vi.fn(async () => {
      throw new Error("model must not run for an ineligible stage");
    });
    const pageMessages = vi.fn(async () => []);
    const v3 = { client: { decideV3 }, playbook: "", catalog: [] } as unknown as {
      client: SellerV3Client;
      playbook: string;
      catalog: [];
    };

    await expect(handler(
      new Date(start.getTime() + 2 * 3600_000 + 60_000),
      CURRENT_TEST_VERSION,
      v3,
      pageMessages,
    )(job(inboundId, 1)))
      .resolves.toContain("skipped:stage_ineligible");

    expect(pageMessages).not.toHaveBeenCalled();
    expect(decideV3).not.toHaveBeenCalled();
    expect(+(await pool.query(
      "SELECT count(*) FROM outbound_replies WHERE effect_key LIKE $1",
      [`follow-up:${inboundId}:%`],
    )).rows[0].count).toBe(0);
    expect(+(await pool.query(
      `SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'
       AND payload->>'replyId' IN (SELECT id::text FROM outbound_replies WHERE effect_key LIKE $1)`,
      [`follow-up:${inboundId}:%`],
    )).rows[0].count).toBe(0);
  });

  test("keeps the legacy path when persisted sales stage is null", async () => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const inboundId = await ingest(`psid-${randomUUID()}`, "Cât costă ME1010?", start);
    await markAnswered(inboundId, new Date(start.getTime() + 60_000));
    const persisted = await pool.query<{ sales_stage: string | null }>(
      `SELECT conversation.sales_stage FROM conversations AS conversation
       JOIN messages AS message ON message.conversation_id=conversation.id WHERE message.id=$1`,
      [inboundId],
    );
    expect(persisted.rows[0]?.sales_stage).toBeNull();

    await expect(handler(new Date(start.getTime() + 2 * 3600_000 + 60_000))(job(inboundId, 1)))
      .resolves.toContain("follow-up:1:prepared:");
  });

  test("an eligible stage keeps the completed-order hard stop", async () => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const inboundId = await ingest(`psid-${randomUUID()}`, "Cât costă ME1010?", start);
    await markAnswered(inboundId, new Date(start.getTime() + 60_000));
    await persistStage(inboundId, "first_question");
    await pool.query(
      `INSERT INTO outbound_replies
         (conversation_id, recipient_id, body, channel, effect_key, status, sent_at)
       SELECT conversation_id, 'psid', 'Comanda a fost înregistrată.', channel, $2, 'sent', $3
       FROM messages WHERE id=$1`,
      [inboundId, `test-order:${randomUUID()}`, new Date(start.getTime() + 90_000)],
    );

    await expect(handler(new Date(start.getTime() + 2 * 3600_000 + 60_000))(job(inboundId, 1)))
      .resolves.toContain("skipped:ordered");
  });

  test.each(["first_question", null] as const)(
    "keeps the deterministic decline hard stop with v3 and stage %s",
    async (stage) => {
      const start = new Date(Date.now() - 3 * 3600_000);
      const inboundId = await ingest(`psid-${randomUUID()}`, "Nu doresc, mulțumesc.", start);
      await markAnswered(inboundId, new Date(start.getTime() + 60_000));
      if (stage !== null) await persistStage(inboundId, stage);
      const decision: SellerV3Decision = {
        understanding: {
          productSku: null,
          quantity: null,
          stage: "first_question",
          customerAlreadyGave: [],
        },
        action: "reply",
        handoffReason: null,
        language: "RO",
        replyText: "Cu ce vă pot ajuta?",
        pricesUsed: [],
        knowledgeQuotes: [],
        tokenUsage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
      };
      const decideV3 = vi.fn(async () => decision);
      const v3 = { client: { decideV3 }, playbook: "", catalog: [] } as unknown as {
        client: SellerV3Client;
        playbook: string;
        catalog: [];
      };

      const receipt = await handler(
        new Date(start.getTime() + 2 * 3600_000 + 60_000),
        CURRENT_TEST_VERSION,
        v3,
      )(job(inboundId, 1));

      expect(receipt).toContain("skipped:declined");
      expect(receipt).not.toContain("Nu doresc");
      expect(decideV3).not.toHaveBeenCalled();
      expect(+(await pool.query(
        "SELECT count(*) FROM outbound_replies WHERE effect_key LIKE $1",
        [`follow-up:${inboundId}:%`],
      )).rows[0].count).toBe(0);
      expect(+(await pool.query(
        `SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'
         AND payload->>'replyId' IN (SELECT id::text FROM outbound_replies WHERE effect_key LIKE $1)`,
        [`follow-up:${inboundId}:%`],
      )).rows[0].count).toBe(0);
    },
  );

  test("allows a new eligible request after an earlier refusal when the page replied", async () => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const contactId = `psid-${randomUUID()}`;
    await ingest(contactId, "Nu doresc, mulțumesc.", start);
    const latestAt = new Date(start.getTime() + 10 * 60_000);
    const latest = await ingest(contactId, "Acum vreau să comand crema.", latestAt);
    await persistStage(latest, "choosing_quantity");
    const pageMessages = vi.fn(async () => [{
      id: "page-answer-after-new-request",
      providerMessageId: "page-answer-after-new-request",
      text: "Bună ziua, vă putem ajuta.",
      occurredAt: new Date(latestAt.getTime() + 60_000),
      direction: "outbound" as const,
      hasAttachments: false,
    }]);
    const decision: SellerV3Decision = {
      understanding: {
        productSku: null,
        quantity: null,
        stage: "choosing_quantity",
        customerAlreadyGave: [],
      },
      action: "reply",
      handoffReason: null,
      language: "RO",
      replyText: "Cu ce cantitate doriți să continuați?",
      pricesUsed: [],
      knowledgeQuotes: [],
      tokenUsage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
    };
    const decideV3 = vi.fn(async () => decision);
    const v3 = { client: { decideV3 }, playbook: "", catalog: [] } as unknown as {
      client: SellerV3Client;
      playbook: string;
      catalog: [];
    };

    const receipt = await handler(
      new Date(latestAt.getTime() + 2 * 3600_000 + 60_000),
      CURRENT_TEST_VERSION,
      v3,
      pageMessages as never,
    )(job(latest, 1));

    expect(receipt).toContain("follow-up:1:prepared:");
    expect(decideV3).toHaveBeenCalledTimes(1);
    expect(pageMessages).toHaveBeenCalled();
    expect(+(await pool.query(
      "SELECT count(*) FROM outbound_replies WHERE effect_key=$1",
      [`follow-up:${latest}:1`],
    )).rows[0].count).toBe(1);
  });

  test("rechecks stage under lock before persisting a model reply", async () => {
    const start = new Date(Date.now() - 3 * 3600_000);
    const inboundId = await ingest(`psid-${randomUUID()}`, "Cât costă ME1010?", start);
    await markAnswered(inboundId, new Date(start.getTime() + 60_000));
    await persistStage(inboundId, "first_question");
    const modelEntered = deferred();
    const releaseModel = deferred();
    const decision: SellerV3Decision = {
      understanding: {
        productSku: null,
        quantity: null,
        stage: "first_question",
        customerAlreadyGave: [],
      },
      action: "reply",
      handoffReason: null,
      language: "RO",
      replyText: "Cu ce vă pot ajuta?",
      pricesUsed: [],
      knowledgeQuotes: [],
      tokenUsage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
    };
    const decideV3 = vi.fn(async () => {
      modelEntered.resolve();
      await releaseModel.promise;
      return decision;
    });
    const v3 = { client: { decideV3 }, playbook: "", catalog: [] } as unknown as {
      client: SellerV3Client;
      playbook: string;
      catalog: [];
    };
    const running = handler(
      new Date(start.getTime() + 2 * 3600_000 + 60_000),
      CURRENT_TEST_VERSION,
      v3,
      undefined,
      "live",
    )(job(inboundId, 1));

    await modelEntered.promise;
    await persistStage(inboundId, "order_complete");
    releaseModel.resolve();

    await expect(running).resolves.toContain("skipped:stage_ineligible");
    expect(decideV3).toHaveBeenCalledTimes(1);
    expect(+(await pool.query(
      "SELECT count(*) FROM outbound_replies WHERE effect_key LIKE $1",
      [`follow-up:${inboundId}:%`],
    )).rows[0].count).toBe(0);
    expect(+(await pool.query(
      `SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'
       AND payload->>'replyId' IN (SELECT id::text FROM outbound_replies WHERE effect_key LIKE $1)`,
      [`follow-up:${inboundId}:%`],
    )).rows[0].count).toBe(0);
  });
});
