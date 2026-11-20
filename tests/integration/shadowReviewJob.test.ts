import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import type { AiModelClient, ModelDecision } from "../../src/ai/types.js";
import type { SellerV3Client, SellerV3Decision, SellerV3Input } from "../../src/ai/sellerV3.js";
import type { SellerV4Client, SellerV4Decision } from "../../src/ai/sellerV4.js";
import { computeKnowledgeVersion } from "../../src/ai/knowledgeVersion.js";
import { loadRuntimeKnowledge } from "../../src/ai/runtimeKnowledge.js";
import {
  publishRuntimeKnowledgeVersion,
  suppressStaleReplyAndScheduleReplacement,
} from "../../src/control/knowledgeVersionGuard.js";
import { createManualTakeoverService } from "../../src/control/manualTakeover.js";
import { claimDraftWindow } from "../../src/db/conversationWorkflowRepository.js";
import { createEventRepository } from "../../src/db/eventRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import { createJobRepository } from "../../src/queue/jobRepository.js";
import type { JobRecord, JobRepository } from "../../src/queue/types.js";
import type { SendPulseHistoryMessage } from "../../src/channels/sendpulse/historyClient.js";
import { createProcessEventJobHandler } from "../../src/workers/processEventJob.js";
import type { InboundEvent } from "../../src/domain/types.js";
import { shouldPrepareApprovalReply } from "../../src/workers/shadowReviewJob.js";
import * as shadowReviewModule from "../../src/workers/shadowReviewJob.js";
import * as workerModule from "../../src/workers/runWorker.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

const pool = createPool(databaseUrl);
const events = createEventRepository(pool);
const jobs = createJobRepository(pool);
const DEFAULT_KNOWLEDGE_VERSION = computeKnowledgeVersion(process.cwd());
let createShadowReviewJobHandler:
  | typeof import("../../src/workers/shadowReviewJob.js").createShadowReviewJobHandler
  | undefined;

beforeAll(async () => {
  await runMigrations(pool);
  const module = await import("../../src/workers/shadowReviewJob.js").catch(
    () => undefined,
  );
  createShadowReviewJobHandler = module?.createShadowReviewJobHandler;
});

beforeEach(async () => {
  await pool.query(
    "TRUNCATE TABLE messages, provider_links, conversations, contacts, inbound_events, jobs, outbound_replies, orders, model_usage CASCADE",
  );
  await publishRuntimeKnowledgeVersion(pool, DEFAULT_KNOWLEDGE_VERSION);
});

afterAll(async () => {
  await pool.end();
});

function sendPulseInboundEvent(
  text: string,
  providerContactId = "sendpulse-contact-" + randomUUID(),
  occurredAt = new Date("2026-10-18T12:00:00.000Z"),
): InboundEvent {
  const eventId = randomUUID();
  return {
    provider: "sendpulse",
    providerEventId: "bot-" + eventId + ":instagram:message-" + eventId,
    eventType: "message.inbound",
    occurredAt,
    payload: {
      channel: "instagram",
      direction: "inbound",
      providerContactId,
      providerMessageId: "sendpulse-message-" + eventId,
      text,
    },
  };
}

function shadowJob(payload: unknown): JobRecord {
  return { jobType: "GENERATE_SHADOW_REVIEW", payload } as JobRecord;
}

async function processInboundEvent(
  event: InboundEvent,
  sellerEngine: "v3" | "v4" = "v3",
): Promise<void> {
  await events.ingestEvent(event);
  const storedEvent = await pool.query<{ id: string }>(
    "SELECT id FROM inbound_events WHERE provider_event_id=$1",
    [event.providerEventId],
  );
  const processJob = {
    jobType: "PROCESS_EVENT",
    payload: { inboundEventId: storedEvent.rows[0]!.id },
  } as JobRecord;
  await createProcessEventJobHandler(pool, { shadowEnabled: true, sellerEngine })(processJob);
  await pool.query(
    `UPDATE jobs SET state='succeeded', completed_at=now(), locked_by=NULL, locked_until=NULL
     WHERE job_type='PROCESS_EVENT' AND payload->>'inboundEventId'=$1`,
    [storedEvent.rows[0]!.id],
  );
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

async function enqueueShadowJob(text: string) {
  const event = sendPulseInboundEvent(text);
  await processInboundEvent(event);

  const message = await pool.query<{ id: string; conversation_id: string }>(
    "SELECT id, conversation_id FROM messages WHERE provider_message_id=$1",
    [((event.payload as { providerMessageId: string }).providerMessageId)],
  );
  const row = message.rows[0];
  if (row === undefined) throw new Error("Expected a persisted inbound message");
  const queued = await pool.query<{ payload: unknown }>(
    "SELECT payload FROM jobs WHERE effect_key=$1",
    [`generate-shadow-review:${row.conversation_id}:1`],
  );
  if (queued.rows[0] === undefined) throw new Error("Expected a queued GENERATE_SHADOW_REVIEW job");
  return {
    shadowJob: shadowJob(queued.rows[0].payload),
    messageId: row.id,
    conversationId: row.conversation_id,
    providerContactId: (event.payload as { providerContactId: string }).providerContactId,
  };
}

async function enqueueMetaShadowJob(
  text: string,
  providerContactId = "meta-contact-" + randomUUID(),
  occurredAt = new Date("2026-10-18T12:00:00.000Z"),
  sellerEngine: "v3" | "v4" = "v3",
) {
  const event = {
    ...sendPulseInboundEvent(text, providerContactId, occurredAt),
    provider: "meta",
  };
  await processInboundEvent(event, sellerEngine);
  const message = await pool.query<{ id: string; conversation_id: string }>(
    "SELECT id, conversation_id FROM messages WHERE provider_message_id=$1",
    [(event.payload as { providerMessageId: string }).providerMessageId],
  );
  const row = message.rows[0];
  if (row === undefined) throw new Error("Expected a persisted Meta inbound message");
  const currentWindow = await pool.query<{ generation: string }>(
    "SELECT generation::text FROM conversation_draft_windows WHERE conversation_id=$1",
    [row.conversation_id],
  );
  const queued = await pool.query<{ payload: unknown }>(
    "SELECT payload FROM jobs WHERE effect_key=$1",
    [`generate-shadow-review:${row.conversation_id}:${currentWindow.rows[0]?.generation ?? "1"}`],
  );
  if (queued.rows[0] === undefined) throw new Error("Expected a queued Meta shadow generation");
  return {
    shadowJob: shadowJob(queued.rows[0].payload),
    messageId: row.id,
    conversationId: row.conversation_id,
    providerContactId: (event.payload as { providerContactId: string }).providerContactId,
    occurredAt: event.occurredAt,
  };
}

async function enqueueHumanOwnedMetaShadowJob(
  text: string,
  providerContactId: string,
  occurredAt: Date,
) {
  const contact = await pool.query<{ id: string }>(
    "INSERT INTO contacts DEFAULT VALUES RETURNING id",
  );
  const conversation = await pool.query<{ id: string }>(
    `INSERT INTO conversations
       (contact_id, state, escalation_reason_code, escalation_requested_at, human_takeover_at)
     VALUES ($1, 'PRELUATA_MANUAL', 'manual_takeover', now(), now()) RETURNING id`,
    [contact.rows[0]!.id],
  );
  await pool.query(
    `INSERT INTO provider_links (provider, channel, external_id, contact_id, conversation_id)
     VALUES ('meta', 'instagram', $1, $2, $3)`,
    [providerContactId, contact.rows[0]!.id, conversation.rows[0]!.id],
  );
  const event = {
    ...sendPulseInboundEvent(text, providerContactId, occurredAt),
    provider: "meta" as const,
  };
  await processInboundEvent(event, "v4");

  const message = await pool.query<{ id: string; conversation_id: string }>(
    "SELECT id, conversation_id FROM messages WHERE provider_message_id=$1",
    [(event.payload as { providerMessageId: string }).providerMessageId],
  );
  const row = message.rows[0];
  if (row === undefined) throw new Error("Expected a persisted human-owned Meta inbound message");
  const currentWindow = await pool.query<{ generation: string }>(
    "SELECT generation::text FROM conversation_draft_windows WHERE conversation_id=$1",
    [row.conversation_id],
  );
  const queued = await pool.query<{ payload: unknown }>(
    "SELECT payload FROM jobs WHERE effect_key=$1",
    [`generate-shadow-review:${row.conversation_id}:${currentWindow.rows[0]?.generation ?? "1"}`],
  );
  if (queued.rows[0] === undefined) throw new Error("Expected a queued human-owned Meta shadow generation");
  return {
    shadowJob: shadowJob(queued.rows[0].payload),
    messageId: row.id,
    conversationId: row.conversation_id,
    providerContactId,
    occurredAt,
  };
}

async function addFragment(
  providerContactId: string,
  text: string,
  occurredAt: Date,
): Promise<{ messageId: string; conversationId: string }> {
  const event = sendPulseInboundEvent(text, providerContactId, occurredAt);
  await processInboundEvent(event);
  const message = await pool.query<{ id: string; conversation_id: string }>(
    "SELECT id, conversation_id FROM messages WHERE provider_message_id=$1",
    [(event.payload as { providerMessageId: string }).providerMessageId],
  );
  const row = message.rows[0];
  if (row === undefined) throw new Error("Expected a persisted inbound fragment");
  return { messageId: row.id, conversationId: row.conversation_id };
}

// The state a worker killed mid-generation leaves behind: the window is
// claimed (`generating`) and nothing else has been persisted.
async function abandonGeneratingWindow(
  conversationId: string,
  generation: number,
): Promise<void> {
  const client = await pool.connect();
  try {
    await expect(
      claimDraftWindow(client, conversationId, generation, new Date()),
    ).resolves.toBe("claimed");
  } finally {
    client.release();
  }
}

async function draftWindowState(conversationId: string) {
  const result = await pool.query<{ generation: string; status: string }>(
    "SELECT generation::text, status FROM conversation_draft_windows WHERE conversation_id=$1",
    [conversationId],
  );
  return result.rows[0];
}

async function reviewedInboundIds(conversationId: string): Promise<string[]> {
  const result = await pool.query<{ inbound_message_id: string }>(
    "SELECT inbound_message_id FROM shadow_reviews WHERE conversation_id=$1",
    [conversationId],
  );
  return result.rows.map((row) => row.inbound_message_id);
}

async function pendingDraftCount(conversationId: string): Promise<number> {
  const result = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM outbound_replies
     WHERE conversation_id=$1 AND status IN ('pending','approved','retry')`,
    [conversationId],
  );
  return result.rows[0]?.count ?? 0;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function acceptedDecision(language: "RO" | "RU"): ModelDecision {
  return {
    action: "reply",
    language,
    replyText:
      "Nu am o ofertă confirmată în acest context; transmit conversația unui operator.",
    factsUsed: [],
    tokenUsage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 },
  };
}

function acceptedV3Decision(
  stage: SellerV3Decision["understanding"]["stage"],
): SellerV3Decision {
  return {
    understanding: {
      productSku: null,
      quantity: null,
      stage,
      customerAlreadyGave: [],
    },
    action: "reply",
    handoffReason: null,
    language: "RO",
    replyText: "Cu ce vă pot ajuta?",
    pricesUsed: [],
    knowledgeQuotes: [],
    tokenUsage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 },
  };
}

function productEvidence(
  input: Parameters<SellerV3Client["decideV3"]>[0],
  sku = "SD40985",
): { sourceId: string; quote: string } {
  const product = input.catalog.find((line) => line.sku === sku);
  if (product?.description === undefined || product.descriptionSourceId === undefined) {
    throw new Error(`Expected an approved description for ${sku}`);
  }
  const quote = product.description.trim().match(/^.{1,140}?(?:[.!?](?:\s|$)|$)/u)?.[0]?.trim()
    ?? product.description.trim().split(/\s+/u).slice(0, 10).join(" ");
  return { sourceId: product.descriptionSourceId, quote };
}

function createV3ShadowHandler(
  decideV3: SellerV3Client["decideV3"],
  options: {
    replyMode?: "shadow" | "approval" | "live";
    autoRegisterOrders?: boolean;
    knowledgeVersion?: string;
    pageMessages?: (contactId: string) => Promise<SendPulseHistoryMessage[]>;
    profileNameReader?: (
      contactId: string,
      channel: "messenger" | "instagram" | undefined,
    ) => Promise<string | undefined>;
  } = {},
) {
  if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
  return createShadowReviewJobHandler(
    pool,
    { decide: async (context) => acceptedDecision(context.facts.language) },
    "synthetic-v3",
    "synthetic-v3",
    loadRuntimeKnowledge(process.cwd()),
    undefined,
    {
      replyMode: options.replyMode ?? "approval",
      autoRegisterOrders: options.autoRegisterOrders ?? false,
      ...(options.knowledgeVersion === undefined ? {} : { knowledgeVersion: options.knowledgeVersion }),
      ...(options.pageMessages === undefined ? {} : { pageMessages: options.pageMessages }),
      ...(options.profileNameReader === undefined ? {} : { profileNameReader: options.profileNameReader }),
      sellerV3: { decideV3 },
    },
  );
}

function acceptedV4Decision(
  overrides: Partial<SellerV4Decision> = {},
): SellerV4Decision {
  return {
    action: "reply",
    replyText: "Cu ce vă pot ajuta?",
    intent: "general_question",
    stage: "first_question",
    orderPatch: {
      quantity: null,
      acceptedOfferTotal: null,
      customerName: null,
      phone: null,
      deliveryAddress: null,
      deliveryMethod: null,
      isTransnistria: null,
      confirmedByCustomer: null,
    },
    productPatch: { sku: null, title: null, sourceId: null, confidence: null },
    handoffReason: null,
    evidenceSourceIds: ["seller-playbook-v2"],
    tokenUsage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 },
    ...overrides,
  };
}

function createV4ShadowHandler(
  decideV4: SellerV4Client["decideV4"],
  options: {
    replyMode?: "shadow" | "approval" | "live";
    autoRegisterOrders?: boolean;
    pageMessages?: (contactId: string) => Promise<SendPulseHistoryMessage[]>;
  } = {},
) {
  if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
  const legacyDecide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
    acceptedDecision(context.facts.language));
  return {
    handler: createShadowReviewJobHandler(
      pool,
      { decide: legacyDecide },
      "synthetic-v4",
      "synthetic-v4",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      {
        replyMode: options.replyMode ?? "approval",
        autoRegisterOrders: options.autoRegisterOrders ?? false,
        sellerEngine: "v4",
        sellerV4: { decideV4 },
        ...(options.pageMessages === undefined ? {} : { pageMessages: options.pageMessages }),
      },
    ),
    legacyDecide,
  };
}

function completeV4OrderDecision(): SellerV4Decision {
  return acceptedV4Decision({
    action: "confirm_order",
    replyText: "",
    intent: "order_confirmation",
    stage: "order_complete",
  });
}

async function seedV4Order(
  includeAddress = true,
  ownerIsHuman = false,
  orderText = "Da, confirm comanda.",
  assistantText?: string,
): Promise<{
  seeded: Awaited<ReturnType<typeof enqueueMetaShadowJob>>;
}> {
  const knowledge = loadRuntimeKnowledge(process.cwd());
  const product = knowledge.products.find((candidate) => candidate.sku === "SD40985");
  const offer = knowledge.offers.find(
    (candidate) => candidate.sku === "SD40985" && candidate.quantity === 1 && candidate.status === "active",
  );
  if (product === undefined || offer === undefined) throw new Error("test_product_offer_missing");
  const providerContactId = `meta-v4-order-${randomUUID()}`;
  const occurredAt = new Date("2026-10-18T12:00:00.000Z");
  const seeded = ownerIsHuman
    ? await enqueueHumanOwnedMetaShadowJob(orderText, providerContactId, occurredAt)
    : await enqueueMetaShadowJob(orderText, providerContactId, occurredAt, "v4");
  await pool.query(
    `INSERT INTO messages (conversation_id,direction,provider,channel,body,occurred_at)
     VALUES ($1,'outbound','meta','instagram',$2,$3)`,
    [
      seeded.conversationId,
      assistantText ?? `Crema Avocado, 1 buc. în total ${offer.price} lei. Confirmați comanda?`,
      new Date(seeded.occurredAt.getTime() - 60_000),
    ],
  );
  await pool.query(
    `UPDATE conversation_sales_state
     SET product_sku=$2, product_name='Crema Avocado', product_source_id=$3,
         product_confidence=1, quantity=1, accepted_offer_total=$4,
         customer_name='Ana Popescu', phone='060000000',
         delivery_address=$5, delivery_method='courier', is_transnistria=false,
         confirmed_by_customer=false
     WHERE conversation_id=$1`,
    [
      seeded.conversationId,
      product.sku,
      product.sourceId,
      offer.price,
      includeAddress ? "Chișinău, str. Decebal 10" : null,
    ],
  );
  return { seeded };
}

async function enableAutomaticOrderRegistration(): Promise<void> {
  await pool.query(
    `INSERT INTO runtime_switches (key, enabled)
     VALUES ('AI_INREGISTREAZA_COMENZI', true)
     ON CONFLICT (key) DO UPDATE SET enabled=true`,
  );
}

async function setStoredStage(
  conversationId: string,
  inboundMessageId: string,
  stage: string,
): Promise<void> {
  await pool.query(
    `UPDATE conversations
     SET sales_stage=$2, sales_stage_source_message_id=$3, sales_stage_updated_at=now()
     WHERE id=$1`,
    [conversationId, stage, inboundMessageId],
  );
}

async function storedStage(conversationId: string) {
  return pool.query<{
    sales_stage: string | null;
    sales_stage_source_message_id: string | null;
    sales_stage_updated_at: Date | null;
  }>(
    `SELECT sales_stage, sales_stage_source_message_id, sales_stage_updated_at
     FROM conversations WHERE id=$1`,
    [conversationId],
  );
}

async function stageEventCount(conversationId: string): Promise<number> {
  const result = await pool.query<{ count: string }>(
    "SELECT count(*) FROM conversation_sales_stage_events WHERE conversation_id=$1",
    [conversationId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

async function followUpJobCount(inboundMessageId: string): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM jobs
     WHERE job_type='FOLLOW_UP' AND payload->>'inboundMessageId'=$1`,
    [inboundMessageId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

async function createReplacementJob(
  seeded: { conversationId: string; messageId: string; shadowJob: JobRecord },
): Promise<{ knowledgeVersion: string; payload: unknown; originalReplyId: string }> {
  const firstVersion = "a".repeat(64);
  const nextVersion = "b".repeat(64);
  await publishRuntimeKnowledgeVersion(pool, firstVersion);
  await createV3ShadowHandler(
    async () => acceptedV3Decision("first_question"),
    { replyMode: "approval", knowledgeVersion: firstVersion },
  )(seeded.shadowJob);
  const review = await pool.query<{ id: string }>(
    "SELECT id FROM shadow_reviews WHERE inbound_message_id=$1 AND knowledge_version=$2",
    [seeded.messageId, firstVersion],
  );
  const reply = await pool.query<{ id: string }>(
    "SELECT id FROM outbound_replies WHERE effect_key=$1",
    [`shadow-review-reply:${review.rows[0]!.id}`],
  );
  await publishRuntimeKnowledgeVersion(pool, nextVersion);
  await runStaleReplyGuard(reply.rows[0]!.id, nextVersion);
  const replacement = await pool.query<{ payload: unknown }>(
    `SELECT payload FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'
     AND payload->>'replacementKnowledgeVersion'=$1`,
    [nextVersion],
  );
  if (replacement.rows[0] === undefined) throw new Error("Expected a queued replacement review");
  return {
    knowledgeVersion: nextVersion,
    payload: replacement.rows[0].payload,
    originalReplyId: reply.rows[0]!.id,
  };
}

describe("GENERATE_SHADOW_REVIEW worker handler", () => {
  test("selects_v4_only_when_flagged_and_reuses_one_decision_for_the_idempotent_review", async () => {
    const seeded = await enqueueMetaShadowJob(
      "Cât costă produsul?",
      `meta-v4-${randomUUID()}`,
      new Date("2026-10-18T12:00:00.000Z"),
      "v4",
    );
    const decideV4 = vi.fn(async () => acceptedV4Decision());
    const { handler, legacyDecide } = createV4ShadowHandler(decideV4);

    await handler(seeded.shadowJob);
    await handler(seeded.shadowJob);

    expect(decideV4).toHaveBeenCalledTimes(1);
    expect(legacyDecide).not.toHaveBeenCalled();
    const review = await pool.query<{ decision: { action: string; understanding?: { stage?: string } } }>(
      "SELECT decision FROM shadow_reviews WHERE inbound_message_id=$1",
      [seeded.messageId],
    );
    expect(review.rows[0]?.decision).toMatchObject({
      action: "reply",
      understanding: { stage: "first_question" },
    });
    expect(+(await pool.query(
      "SELECT count(*) FROM outbound_replies WHERE effect_key LIKE 'shadow-review-reply:%'",
    )).rows[0].count).toBe(1);
  });

  test("keeps an entry-only Meta message active and waits for the real customer question", async () => {
    const seeded = await enqueueMetaShadowJob("Începe");
    const decide = vi.fn(async () => ({
      ...acceptedV3Decision("unclear"),
      action: "handoff" as const,
      handoffReason: "Mesaj neclar",
      replyText: "Am transmis conversația către un operator.",
    }));

    const result = await createV3ShadowHandler(decide)(seeded.shadowJob);

    expect(result).toBe("entry_message_ignored");
    expect(decide).not.toHaveBeenCalled();
    const conversation = await pool.query<{ state: string }>(
      "SELECT state FROM conversations WHERE id=$1",
      [seeded.conversationId],
    );
    expect(conversation.rows[0]?.state).toBe("AI_ACTIVE");
    expect((await pool.query(
      "SELECT 1 FROM operator_handoffs WHERE conversation_id=$1",
      [seeded.conversationId],
    )).rowCount).toBe(0);
    expect((await pool.query(
      "SELECT 1 FROM shadow_reviews WHERE inbound_message_id=$1",
      [seeded.messageId],
    )).rowCount).toBe(0);
  });

  test("persists accepted current v3 stages and appends events only when the value changes", async () => {
    const first = await enqueueMetaShadowJob("Cât costă produsul?");
    const decideFirst = vi.fn(async () => acceptedV3Decision("first_question"));
    await createV3ShadowHandler(decideFirst)(first.shadowJob);

    const firstStage = await storedStage(first.conversationId);
    expect(firstStage.rows[0]).toMatchObject({
      sales_stage: "first_question",
      sales_stage_source_message_id: first.messageId,
      sales_stage_updated_at: expect.any(Date),
    });
    expect(await stageEventCount(first.conversationId)).toBe(1);
    const initiallyScheduled = await pool.query<{ count: string }>(
      `SELECT count(*) FROM jobs
       WHERE job_type='FOLLOW_UP' AND payload->>'inboundMessageId'=$1`,
      [first.messageId],
    );
    expect(initiallyScheduled.rows[0]?.count).toBe("2");

    const second = await enqueueMetaShadowJob(
      "Mai este disponibil?",
      first.providerContactId,
      new Date(first.occurredAt.getTime() + 5 * 60_000),
    );
    await createV3ShadowHandler(decideFirst)(second.shadowJob);
    const sameStage = await storedStage(first.conversationId);
    expect(sameStage.rows[0]?.sales_stage).toBe("first_question");
    expect(sameStage.rows[0]?.sales_stage_source_message_id).toBe(second.messageId);
    expect(sameStage.rows[0]?.sales_stage_updated_at?.getTime()).toBeGreaterThan(
      firstStage.rows[0]!.sales_stage_updated_at!.getTime(),
    );
    expect(await stageEventCount(first.conversationId)).toBe(1);

    const third = await enqueueMetaShadowJob(
      "Cât costă două bucăți?",
      first.providerContactId,
      new Date(first.occurredAt.getTime() + 10 * 60_000),
    );
    await createV3ShadowHandler(async () => acceptedV3Decision("prices_already_given"))(third.shadowJob);
    const changedStage = await storedStage(first.conversationId);
    expect(changedStage.rows[0]).toMatchObject({
      sales_stage: "prices_already_given",
      sales_stage_source_message_id: third.messageId,
    });
    expect(await stageEventCount(first.conversationId)).toBe(2);
  });

  test("retains order_complete after a simple acknowledgement and schedules no follow-ups", async () => {
    const first = await enqueueMetaShadowJob("Vreau să comand crema.");
    await setStoredStage(first.conversationId, first.messageId, "order_complete");
    const acknowledgement = await enqueueMetaShadowJob(
      "Bine, mulțumesc.",
      first.providerContactId,
      new Date(first.occurredAt.getTime() + 5 * 60_000),
    );
    await createV3ShadowHandler(async () => acceptedV3Decision("thanks_or_vague"))(
      acknowledgement.shadowJob,
    );

    expect((await storedStage(first.conversationId)).rows[0]).toMatchObject({
      sales_stage: "order_complete",
      sales_stage_source_message_id: acknowledgement.messageId,
    });
    expect(await stageEventCount(first.conversationId)).toBe(0);
    const followUps = await pool.query<{ count: string }>(
      `SELECT count(*) FROM jobs
       WHERE job_type='FOLLOW_UP' AND payload->>'inboundMessageId'=$1`,
      [acknowledgement.messageId],
    );
    expect(followUps.rows[0]?.count).toBe("0");
  });

  test.each([
    ["order_complete", "Care este prețul pentru produs?", "prices_already_given"],
    ["refused", "Vreau să comand produsul.", "choosing_quantity"],
  ] as const)(
    "accepts a new request after terminal stage %s",
    async (previousStage, inboundText, acceptedStage) => {
      const first = await enqueueMetaShadowJob("Întrebarea inițială despre produs.");
      await setStoredStage(first.conversationId, first.messageId, previousStage);
      const latest = await enqueueMetaShadowJob(
        inboundText,
        first.providerContactId,
        new Date(first.occurredAt.getTime() + 5 * 60_000),
      );
      await createV3ShadowHandler(async () => acceptedV3Decision(acceptedStage))(latest.shadowJob);

      expect((await storedStage(first.conversationId)).rows[0]).toMatchObject({
        sales_stage: acceptedStage,
        sales_stage_source_message_id: latest.messageId,
      });
      expect(await stageEventCount(first.conversationId)).toBe(1);
      const followUps = await pool.query<{ count: string }>(
        `SELECT count(*) FROM jobs
         WHERE job_type='FOLLOW_UP' AND payload->>'inboundMessageId'=$1`,
        [latest.messageId],
      );
      expect(followUps.rows[0]?.count).toBe("2");
    },
  );

  test("does not persist stage after a stale generation", async () => {
    const first = await enqueueMetaShadowJob("Cât costă produsul?");
    await setStoredStage(first.conversationId, first.messageId, "refused");
    const modelEntered = deferred<void>();
    const releaseModel = deferred<void>();
    const decideV3 = vi.fn(async () => {
      modelEntered.resolve();
      await releaseModel.promise;
      return acceptedV3Decision("first_question");
    });
    const handler = createV3ShadowHandler(decideV3);
    const running = handler(first.shadowJob);
    await modelEntered.promise;
    const latest = await enqueueMetaShadowJob(
      "Și pentru două bucăți?",
      first.providerContactId,
      new Date(first.occurredAt.getTime() + 5 * 60_000),
    );
    releaseModel.resolve();
    await expect(running).resolves.toBe("stale");
    expect((await storedStage(first.conversationId)).rows[0]?.sales_stage).toBe("refused");
    expect(await stageEventCount(first.conversationId)).toBe(0);

    await handler(latest.shadowJob);
    expect((await storedStage(first.conversationId)).rows[0]).toMatchObject({
      sales_stage: "first_question",
      sales_stage_source_message_id: latest.messageId,
    });
  });

  test("does not persist stage for a rejected v3 decision", async () => {
    const rejected = await enqueueMetaShadowJob("Cât costă produsul?");
    await setStoredStage(rejected.conversationId, rejected.messageId, "order_complete");
    const rejectedDecision = {
      ...acceptedV3Decision("refused"),
      replyText: "Produsul costă 123456789 lei.",
      pricesUsed: [123456789],
      action: "reply" as const,
    };
    const rejectedHandler = createV3ShadowHandler(async () => rejectedDecision);
    await rejectedHandler(rejected.shadowJob);
    expect((await storedStage(rejected.conversationId)).rows[0]?.sales_stage).toBe("order_complete");
    expect(await stageEventCount(rejected.conversationId)).toBe(0);
  });

  test("does not persist stage for a legacy v2 decision", async () => {
    const legacy = await enqueueMetaShadowJob("Cât costă produsul?");
    await setStoredStage(legacy.conversationId, legacy.messageId, "refused");
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const legacyHandler = createShadowReviewJobHandler(
      pool,
      { decide: async (context) => acceptedDecision(context.facts.language) },
      "synthetic-v2",
      "synthetic-v2",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "approval" },
    );
    await legacyHandler(legacy.shadowJob);
    expect((await storedStage(legacy.conversationId)).rows[0]?.sales_stage).toBe("refused");
    expect(await stageEventCount(legacy.conversationId)).toBe(0);
  });

  test("rolls back stage, event, and review together after a final persistence failure", async () => {
    const seeded = await enqueueMetaShadowJob("Cât costă produsul?");
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `task5_fail_model_usage_fn_${suffix}`;
    const triggerName = `task5_fail_model_usage_${suffix}`;
    await pool.query(
      `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'synthetic task 5 final persistence failure'; END $$`,
    );
    await pool.query(
      `CREATE TRIGGER ${triggerName} BEFORE INSERT ON model_usage
       FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
    );
    const handler = createV3ShadowHandler(async () => acceptedV3Decision("first_question"));
    try {
      await expect(handler(seeded.shadowJob)).rejects.toThrow(
        "synthetic task 5 final persistence failure",
      );
      expect((await storedStage(seeded.conversationId)).rows[0]?.sales_stage).toBeNull();
      expect(await stageEventCount(seeded.conversationId)).toBe(0);
      expect(+(await pool.query(
        "SELECT count(*) FROM shadow_reviews WHERE conversation_id=$1",
        [seeded.conversationId],
      )).rows[0].count).toBe(0);
    } finally {
      await pool.query(`DROP TRIGGER ${triggerName} ON model_usage`);
      await pool.query(`DROP FUNCTION ${functionName}()`);
    }
  });

  test("replacement review persists current v3 stage for approval without scheduling additional follow-ups", async () => {
    const seeded = await enqueueMetaShadowJob("Vreau să comand produsul.");
    const firstVersion = "a".repeat(64);
    const nextVersion = "b".repeat(64);
    await publishRuntimeKnowledgeVersion(pool, firstVersion);
    const firstHandler = createV3ShadowHandler(
      async () => acceptedV3Decision("first_question"),
      { replyMode: "approval", knowledgeVersion: firstVersion },
    );
    await firstHandler(seeded.shadowJob);
    const followUpsBeforeReplacement = await followUpJobCount(seeded.messageId);
    const originalReview = await pool.query<{ id: string }>(
      "SELECT id FROM shadow_reviews WHERE inbound_message_id=$1 AND knowledge_version=$2",
      [seeded.messageId, firstVersion],
    );
    const originalReply = await pool.query<{ id: string }>(
      "SELECT id FROM outbound_replies WHERE effect_key=$1",
      [`shadow-review-reply:${originalReview.rows[0]!.id}`],
    );
    await publishRuntimeKnowledgeVersion(pool, nextVersion);
    await runStaleReplyGuard(originalReply.rows[0]!.id, nextVersion);
    const replacement = await pool.query<{ payload: unknown }>(
      `SELECT payload FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'
       AND payload->>'replacementKnowledgeVersion'=$1`,
      [nextVersion],
    );
    expect(replacement.rows).toHaveLength(1);

    await createV3ShadowHandler(
      async () => acceptedV3Decision("choosing_quantity"),
      { replyMode: "live", knowledgeVersion: nextVersion },
    )(shadowJob(replacement.rows[0]!.payload));

    expect((await storedStage(seeded.conversationId)).rows[0]).toMatchObject({
      sales_stage: "choosing_quantity",
      sales_stage_source_message_id: seeded.messageId,
    });
    expect(await followUpJobCount(seeded.messageId)).toBe(followUpsBeforeReplacement);
    const replacementReply = await pool.query<{ status: string; approved_at: Date | null }>(
      `SELECT status, approved_at FROM outbound_replies
       WHERE effect_key IN (SELECT 'shadow-review-reply:' || id::text
                            FROM shadow_reviews WHERE inbound_message_id=$1 AND knowledge_version=$2)`,
      [seeded.messageId, nextVersion],
    );
    expect(replacementReply.rows).toEqual([{ status: "pending", approved_at: null }]);
    expect(+(await pool.query(
      `SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'
       AND payload->>'replyId' IN (SELECT id::text FROM outbound_replies WHERE conversation_id=$1)`,
      [seeded.conversationId],
    )).rows[0].count).toBe(0);
  });

  test.each(["before-model", "after-model"] as const)(
    "replacement with a page reply %s schedules no additional follow-ups and stays scheduled for manual review",
    async (timing) => {
      const seeded = await enqueueMetaShadowJob("Vreau să comand produsul.");
      const replacement = await createReplacementJob(seeded);
      const followUpsBeforeReplacement = await followUpJobCount(seeded.messageId);
      let pageReplyVisible = timing === "before-model";
      const pageReply = [{
        id: `page-reply-${timing}`,
        text: "Am răspuns deja de pe pagină.",
        occurredAt: new Date(seeded.occurredAt.getTime() + 1_000),
        direction: "outbound" as const,
        hasAttachments: false,
      }];
      const pageMessages = vi.fn(async () => pageReplyVisible ? pageReply : []);
      const decideV3 = vi.fn(async () => {
        if (timing === "after-model") pageReplyVisible = true;
        return acceptedV3Decision("choosing_quantity");
      });

      await expect(createV3ShadowHandler(decideV3, {
        replyMode: "live",
        knowledgeVersion: replacement.knowledgeVersion,
        pageMessages,
      })(shadowJob(replacement.payload))).resolves.toBe("stale");

      expect(decideV3).toHaveBeenCalledTimes(timing === "before-model" ? 0 : 1);
      expect((await storedStage(seeded.conversationId)).rows[0]).toMatchObject({
        sales_stage: "first_question",
        sales_stage_source_message_id: seeded.messageId,
      });
      expect(await stageEventCount(seeded.conversationId)).toBe(1);
      expect(+(await pool.query(
        `SELECT count(*) FROM shadow_reviews
         WHERE inbound_message_id=$1 AND knowledge_version=$2`,
        [seeded.messageId, replacement.knowledgeVersion],
      )).rows[0].count).toBe(0);
      expect(await followUpJobCount(seeded.messageId)).toBe(followUpsBeforeReplacement);
      expect(+(await pool.query(
        `SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'
         AND payload->>'replyId' IN (SELECT id::text FROM outbound_replies WHERE conversation_id=$1)`,
        [seeded.conversationId],
      )).rows[0].count).toBe(0);
      const originalReply = await pool.query<{ status: string; approved_at: Date | null }>(
        "SELECT status, approved_at FROM outbound_replies WHERE id=$1",
        [replacement.originalReplyId],
      );
      expect(originalReply.rows[0]).toEqual({ status: "suppressed", approved_at: null });
      const attempt = await pool.query<{ status: string }>(
        `SELECT status FROM knowledge_replacement_attempts
         WHERE conversation_id=$1 AND inbound_message_id=$2 AND knowledge_version=$3`,
        [seeded.conversationId, seeded.messageId, replacement.knowledgeVersion],
      );
      expect(attempt.rows[0]?.status).toBe("scheduled");
    },
  );

  test("validates the optional replacement version marker and keeps payload shapes strict", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const version = "a".repeat(64);
    await publishRuntimeKnowledgeVersion(pool, version);
    const handler = createShadowReviewJobHandler(
      pool,
      { decide: async (context) => acceptedDecision(context.facts.language) },
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { knowledgeVersion: version },
    );

    await expect(handler(shadowJob({
      conversationId: randomUUID(),
      generation: 1,
      replacementKnowledgeVersion: version,
    }))).resolves.toBe("stale");
    await expect(handler(shadowJob({
      conversationId: randomUUID(),
      generation: 1,
      replacementKnowledgeVersion: "INVALID",
    }))).rejects.toThrow(/replacementKnowledgeVersion/);
    await expect(handler(shadowJob({
      conversationId: randomUUID(),
      generation: 1,
      replacementKnowledgeVersion: version,
      unexpected: true,
    }))).rejects.toThrow(/payload/);
    await expect(handler(shadowJob({
      inboundMessageId: randomUUID(),
      replacementKnowledgeVersion: version,
    }))).rejects.toThrow(/payload/);
  });

  test("a worker with the old version defers a replacement job without claiming its window", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const workerVersion = "a".repeat(64);
    const currentVersion = "b".repeat(64);
    const staleReply = await pool.query<{ id: string }>(
      `INSERT INTO outbound_replies
         (conversation_id, recipient_id, body, channel, effect_key, knowledge_version)
       VALUES ($1, 'sendpulse-contact', 'Draft vechi', 'instagram', $2, $3) RETURNING id`,
      [seeded.conversationId, `stale-${randomUUID()}`, workerVersion],
    );
    await pool.query(
      "UPDATE jobs SET state='succeeded', completed_at=now() WHERE effect_key=$1",
      [`generate-shadow-review:${seeded.conversationId}:1`],
    );
    await publishRuntimeKnowledgeVersion(pool, currentVersion);
    await runStaleReplyGuard(staleReply.rows[0]!.id, currentVersion);
    const queued = await pool.query<{ id: string; payload: unknown; effect_key: string }>(
      `SELECT id, payload, effect_key FROM jobs
       WHERE job_type='GENERATE_SHADOW_REVIEW' AND payload->>'replacementKnowledgeVersion'=$1`,
      [currentVersion],
    );
    expect(queued.rows).toHaveLength(1);
    const job = shadowJob(queued.rows[0]!.payload);
    const oldHandler = createShadowReviewJobHandler(
      pool,
      { decide: vi.fn(async (context) => acceptedDecision(context.facts.language)) },
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "live", knowledgeVersion: workerVersion },
    );
    const claim = await jobs.claimNextJob("worker-a", new Date(Date.now() + 60_000), 60);
    expect(claim?.id).toBe(queued.rows[0]!.id);
    await expect(oldHandler(job)).rejects.toMatchObject({ name: "DeferredJobError" });
    await jobs.failJob(queued.rows[0]!.id, "JOB_NOT_DUE", new Date(Date.now() + 30_000));

    const afterOldWorker = await pool.query<{
      window_status: string;
      generation: string;
      reviews: number;
      attempt_status: string;
      job_state: string;
    }>(
      `SELECT draft_window.status AS window_status, draft_window.generation::text AS generation,
              (SELECT count(*)::int FROM shadow_reviews WHERE conversation_id=$1) AS reviews,
              attempt.status AS attempt_status, job.state AS job_state
       FROM conversation_draft_windows AS draft_window
       JOIN knowledge_replacement_attempts AS attempt
         ON attempt.conversation_id=draft_window.conversation_id
       JOIN jobs AS job ON job.id=$2
       WHERE draft_window.conversation_id=$1`,
      [seeded.conversationId, queued.rows[0]!.id],
    );
    expect(afterOldWorker.rows[0]).toMatchObject({
      window_status: "open",
      generation: "2",
      reviews: 0,
      attempt_status: "scheduled",
      job_state: "queued",
    });

    await pool.query("UPDATE jobs SET next_attempt_at=now()-interval '1 millisecond' WHERE id=$1", [queued.rows[0]!.id]);
    const readyJob = await pool.query<{ state: string; attempts: number; next_attempt_at: Date }>(
      "SELECT state, attempts, next_attempt_at FROM jobs WHERE id=$1",
      [queued.rows[0]!.id],
    );
    expect(readyJob.rows[0]).toMatchObject({ state: "queued", attempts: 0 });
    const currentClaim = await jobs.claimNextJob("worker-b", new Date(), 60);
    expect(currentClaim?.id).toBe(queued.rows[0]!.id);
    const currentHandler = createShadowReviewJobHandler(
      pool,
      { decide: async (context) => acceptedDecision(context.facts.language) },
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "live", knowledgeVersion: currentVersion },
    );
    await currentHandler(currentClaim!);
    await jobs.completeJob(currentClaim!.id);
    const persisted = await pool.query<{ knowledge_version: string; status: string }>(
      `SELECT review.knowledge_version, reply.status
       FROM shadow_reviews AS review
       JOIN outbound_replies AS reply
         ON reply.effect_key='shadow-review-reply:'||review.id::text
       WHERE review.inbound_message_id=$1`,
      [seeded.messageId],
    );
    expect(persisted.rows).toEqual([{ knowledge_version: currentVersion, status: "pending" }]);
    const attempt = await pool.query<{ status: string }>(
      `SELECT status FROM knowledge_replacement_attempts
       WHERE conversation_id=$1 AND inbound_message_id=$2 AND knowledge_version=$3`,
      [seeded.conversationId, seeded.messageId, currentVersion],
    );
    expect(attempt.rows).toEqual([{ status: "completed" }]);
  });

  test("a B-to-C change during model work persists only the current C replacement", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const versionA = "a".repeat(64);
    const versionB = "b".repeat(64);
    const versionC = "c".repeat(64);
    const staleReply = await pool.query<{ id: string }>(
      `INSERT INTO outbound_replies
         (conversation_id, recipient_id, body, channel, effect_key, knowledge_version)
       VALUES ($1, 'sendpulse-contact', 'Draft vechi', 'instagram', $2, $3) RETURNING id`,
      [seeded.conversationId, `stale-${randomUUID()}`, versionA],
    );
    await pool.query(
      "UPDATE jobs SET state='succeeded', completed_at=now() WHERE effect_key=$1",
      [`generate-shadow-review:${seeded.conversationId}:1`],
    );
    await publishRuntimeKnowledgeVersion(pool, versionB);
    await runStaleReplyGuard(staleReply.rows[0]!.id, versionB);
    const replacementJob = await pool.query<{ payload: unknown }>(
      `SELECT payload FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'
       AND payload->>'replacementKnowledgeVersion'=$1`,
      [versionB],
    );
    expect(replacementJob.rows).toHaveLength(1);
    const reviewsBeforeB = await pool.query<{ id: string; knowledge_version: string }>(
      "SELECT id, knowledge_version FROM shadow_reviews WHERE inbound_message_id=$1",
      [seeded.messageId],
    );
    expect(reviewsBeforeB.rows).toEqual([]);
    const modelEntered = deferred<void>();
    const releaseModel = deferred<void>();
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      modelEntered.resolve();
      await releaseModel.promise;
      return acceptedDecision(context.facts.language);
    });
    const handlerB = createShadowReviewJobHandler(
      pool, { decide }, "synthetic", "synthetic", loadRuntimeKnowledge(process.cwd()), undefined,
      { replyMode: "live", knowledgeVersion: versionB },
    );
    const generationB = handlerB(shadowJob(replacementJob.rows[0]?.payload));
    await modelEntered.promise;
    await publishRuntimeKnowledgeVersion(pool, versionC);
    releaseModel.resolve();
    await expect(generationB).resolves.toBe("stale");

    const attempts = await pool.query<{ knowledge_version: string; generation: string; status: string }>(
      `SELECT knowledge_version, generation::text, status FROM knowledge_replacement_attempts
       WHERE conversation_id=$1 AND inbound_message_id=$2 ORDER BY knowledge_version`,
      [seeded.conversationId, seeded.messageId],
    );
    expect(attempts.rows).toEqual([
      { knowledge_version: versionB, generation: "2", status: "obsolete" },
      { knowledge_version: versionC, generation: "3", status: "scheduled" },
    ]);
    const cJob = await pool.query<{ payload: { generation: number }; state: string }>(
      `SELECT payload, state FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'
       AND payload->>'replacementKnowledgeVersion'=$1`,
      [versionC],
    );
    expect(cJob.rows).toHaveLength(1);
    expect(cJob.rows[0]?.state).toBe("queued");
    expect(cJob.rows[0]?.payload.generation).toBe(3);
    const businessState = await pool.query<{ state: string }>(
      "SELECT state FROM conversations WHERE id=$1",
      [seeded.conversationId],
    );
    expect(businessState.rows[0]?.state).toBe("AI_ACTIVE");
    expect(+(await pool.query(
      "SELECT count(*) FROM shadow_reviews WHERE inbound_message_id=$1", [seeded.messageId],
    )).rows[0]!.count).toBe(0);
    expect(+(await pool.query(
      "SELECT count(*) FROM outbound_replies WHERE conversation_id=$1 AND status='pending'",
      [seeded.conversationId],
    )).rows[0]!.count).toBe(0);

    const handlerC = createShadowReviewJobHandler(
      pool,
      { decide: async (context) => acceptedDecision(context.facts.language) },
      "synthetic", "synthetic", loadRuntimeKnowledge(process.cwd()), undefined,
      { replyMode: "live", knowledgeVersion: versionC },
    );
    await handlerC(shadowJob(cJob.rows[0]?.payload));
    const final = await pool.query<{ knowledge_version: string; status: string }>(
      `SELECT review.knowledge_version, reply.status
       FROM shadow_reviews AS review
       JOIN outbound_replies AS reply ON reply.effect_key='shadow-review-reply:'||review.id::text
       WHERE review.inbound_message_id=$1`,
      [seeded.messageId],
    );
    expect(final.rows).toEqual([{ knowledge_version: versionC, status: "pending" }]);
    const completed = await pool.query<{ status: string }>(
      `SELECT status FROM knowledge_replacement_attempts
       WHERE conversation_id=$1 AND inbound_message_id=$2 AND knowledge_version=$3`,
      [seeded.conversationId, seeded.messageId, versionC],
    );
    expect(completed.rows).toEqual([{ status: "completed" }]);
  });

  test("claims one exact due generation and rejects a duplicate invocation before model call", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
      acceptedDecision(context.facts.language),
    );
    const handler = createShadowReviewJobHandler(pool, { decide }, "synthetic", "synthetic");

    await handler(seeded.shadowJob);
    await handler(seeded.shadowJob);

    expect(decide).toHaveBeenCalledTimes(1);
    expect(+(await pool.query("SELECT count(*) FROM shadow_reviews")).rows[0].count).toBe(1);
  });

  test("a not-yet-due generation requeues the same job and succeeds when due", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const dueAt = new Date(Date.now() + 1_000);
    await pool.query(
      "UPDATE conversation_draft_windows SET due_at=$2 WHERE conversation_id=$1",
      [seeded.conversationId, dueAt],
    );
    await pool.query(
      "UPDATE jobs SET next_attempt_at=now()-interval '1 millisecond' WHERE effect_key=$1",
      [`generate-shadow-review:${seeded.conversationId}:1`],
    );
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
      acceptedDecision(context.facts.language),
    );
    const handler = createShadowReviewJobHandler(pool, { decide }, "synthetic", "synthetic");

    const module = workerModule as typeof workerModule & {
      DeferredJobError?: new (retryAt: Date) => Error;
    };
    expect(module.DeferredJobError).toBeTypeOf("function");
    if (module.DeferredJobError === undefined) return;
    const controller = new AbortController();
    const claimedJobs: JobRecord[] = [];
    const failures: Array<[string, string, Date | null]> = [];
    const queuedAfterDeferral: Array<{ state: string; next_attempt_at: Date }> = [];
    const repository: JobRepository = {
      enqueueJob: (input) => jobs.enqueueJob(input),
      claimNextJob: async (workerId, now, leaseSeconds) => {
        const job = await jobs.claimNextJob(workerId, now, leaseSeconds);
        if (job !== null) claimedJobs.push(job);
        return job;
      },
      completeJob: async (jobId, receipt) => {
        await jobs.completeJob(jobId, receipt);
        controller.abort();
      },
      failJob: async (jobId, errorCode, retryAt) => {
        failures.push([jobId, errorCode, retryAt]);
        await jobs.failJob(jobId, errorCode, retryAt);
        const queued = await pool.query<{ state: string; next_attempt_at: Date }>(
          "SELECT state, next_attempt_at FROM jobs WHERE id=$1",
          [jobId],
        );
        queuedAfterDeferral.push(queued.rows[0]!);
      },
    };
    await workerModule.runWorker({
      repository,
      workerId: "shadow-due-test",
      leaseSeconds: 60,
      pollIntervalMs: 5,
      handler,
    }, controller.signal);

    const original = claimedJobs[0];
    expect(original?.effectKey).toBe(`generate-shadow-review:${seeded.conversationId}:1`);
    expect(claimedJobs).toHaveLength(2);
    expect(claimedJobs.map((job) => [job.id, job.effectKey, job.attempts])).toEqual([
      [original?.id, original?.effectKey, 1],
      [original?.id, original?.effectKey, 1],
    ]);
    expect(failures).toEqual([[original!.id, "JOB_NOT_DUE", dueAt]]);
    expect(queuedAfterDeferral).toEqual([{ state: "queued", next_attempt_at: dueAt }]);
    const deferredRows = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM jobs WHERE effect_key LIKE '%:deferred'",
    );
    expect(deferredRows.rows[0]?.count).toBe(0);
    const completedJob = await pool.query<{
      state: string;
      attempts: number;
      effect_key: string;
      next_attempt_at: Date;
    }>("SELECT state, attempts, effect_key, next_attempt_at FROM jobs WHERE id=$1", [original?.id]);
    expect(completedJob.rows[0]).toEqual({
      state: "succeeded",
      attempts: 1,
      effect_key: `generate-shadow-review:${seeded.conversationId}:1`,
      next_attempt_at: dueAt,
    });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(+(await pool.query("SELECT count(*) FROM shadow_reviews")).rows[0].count).toBe(1);
  });

  test("reopens a failed model generation so runWorker retries the same job", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const effectKey = `generate-shadow-review:${seeded.conversationId}:1`;
    await pool.query(
      "UPDATE jobs SET next_attempt_at=now()-interval '1 millisecond' WHERE effect_key=$1",
      [effectKey],
    );
    const decide = vi.fn()
      .mockRejectedValueOnce(new Error("synthetic model failure"))
      .mockImplementation(async (context: Parameters<AiModelClient["decide"]>[0]) =>
        acceptedDecision(context.facts.language),
      );
    const handler = createShadowReviewJobHandler(pool, { decide }, "synthetic", "synthetic");
    const controller = new AbortController();
    const claimedJobs: JobRecord[] = [];
    const failures: Array<[string, string, Date | null]> = [];
    const queuedAfterFailure: Array<{ state: string; attempts: number }> = [];
    const repository: JobRepository = {
      enqueueJob: (input) => jobs.enqueueJob(input),
      claimNextJob: async (workerId, now, leaseSeconds) => {
        const job = await jobs.claimNextJob(workerId, now, leaseSeconds);
        if (job !== null) claimedJobs.push(job);
        return job;
      },
      completeJob: async (jobId, receipt) => {
        await jobs.completeJob(jobId, receipt);
        controller.abort();
      },
      failJob: async (jobId, errorCode, retryAt) => {
        failures.push([jobId, errorCode, retryAt]);
        await jobs.failJob(jobId, errorCode, new Date(Date.now() - 1));
        const queued = await pool.query<{ state: string; attempts: number }>(
          "SELECT state, attempts FROM jobs WHERE id=$1",
          [jobId],
        );
        queuedAfterFailure.push(queued.rows[0]!);
      },
    };
    await workerModule.runWorker({
      repository,
      workerId: "shadow-model-retry-test",
      leaseSeconds: 60,
      pollIntervalMs: 5,
      handler,
    }, controller.signal);

    expect(claimedJobs).toHaveLength(2);
    expect(claimedJobs.map((job) => [job.id, job.effectKey, job.attempts])).toEqual([
      [claimedJobs[0]?.id, effectKey, 1],
      [claimedJobs[0]?.id, effectKey, 2],
    ]);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.[1]).toBe("UNCLASSIFIED_ERROR");
    expect(queuedAfterFailure).toEqual([{ state: "queued", attempts: 1 }]);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(+(await pool.query("SELECT count(*) FROM shadow_reviews WHERE conversation_id=$1", [seeded.conversationId])).rows[0].count).toBe(1);
    const jobState = await pool.query<{ state: string; attempts: number; effect_key: string }>(
      "SELECT state, attempts, effect_key FROM jobs WHERE effect_key=$1",
      [effectKey],
    );
    expect(jobState.rows[0]).toEqual({ state: "succeeded", attempts: 2, effect_key: effectKey });
  });

  test("reopens after a final persistence error and retries without duplicate records", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `task3_fail_model_usage_fn_${suffix}`;
    const triggerName = `task3_fail_model_usage_${suffix}`;
    await pool.query(
      `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'synthetic final persistence failure'; END $$`,
    );
    await pool.query(
      `CREATE TRIGGER ${triggerName} BEFORE INSERT ON model_usage
       FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
    );
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
      acceptedDecision(context.facts.language),
    );
    const handler = createShadowReviewJobHandler(pool, { decide }, "synthetic", "synthetic");
    try {
      await expect(handler(seeded.shadowJob)).rejects.toThrow("synthetic final persistence failure");
      const afterFailure = await pool.query<{ status: string }>(
        "SELECT status FROM conversation_draft_windows WHERE conversation_id=$1",
        [seeded.conversationId],
      );
      expect(afterFailure.rows[0]?.status).toBe("open");
      expect(+(await pool.query("SELECT count(*) FROM shadow_reviews WHERE conversation_id=$1", [seeded.conversationId])).rows[0].count).toBe(0);
    } finally {
      await pool.query(`DROP TRIGGER ${triggerName} ON model_usage`);
      await pool.query(`DROP FUNCTION ${functionName}()`);
    }

    await handler(seeded.shadowJob);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(+(await pool.query("SELECT count(*) FROM shadow_reviews WHERE conversation_id=$1", [seeded.conversationId])).rows[0].count).toBe(1);
    expect(+(await pool.query("SELECT count(*) FROM model_usage WHERE effect_key=$1", [`shadow-review:${seeded.messageId}`])).rows[0].count).toBe(1);
  });

  test("after a worker kill the reclaimed job resumes its abandoned window and persists exactly one draft (C-2)", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const effectKey = `generate-shadow-review:${seeded.conversationId}:1`;
    await pool.query(
      "UPDATE jobs SET next_attempt_at=now()-interval '1 millisecond' WHERE effect_key=$1",
      [effectKey],
    );

    // Attempt 1 claims the job and the window, then the worker is killed
    // before the model answers: the job stays `running`, the window `generating`.
    const killedAttempt = await jobs.claimNextJob("shadow-killed-worker", new Date(), 60);
    expect(killedAttempt?.effectKey).toBe(effectKey);
    expect(killedAttempt?.attempts).toBe(1);
    await abandonGeneratingWindow(seeded.conversationId, 1);
    expect(await draftWindowState(seeded.conversationId)).toEqual({
      generation: "1",
      status: "generating",
    });
    await pool.query(
      "UPDATE jobs SET locked_until=now()-interval '1 second' WHERE effect_key=$1",
      [effectKey],
    );

    // Attempt 2: the expired lease lets the queue reclaim the same job.
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
      acceptedDecision(context.facts.language),
    );
    const handler = createShadowReviewJobHandler(
      pool, { decide }, "synthetic", "synthetic", loadRuntimeKnowledge(process.cwd()),
      undefined, { replyMode: "approval" },
    );
    const controller = new AbortController();
    const claimedJobs: JobRecord[] = [];
    const repository: JobRepository = {
      enqueueJob: (input) => jobs.enqueueJob(input),
      claimNextJob: async (workerId, now, leaseSeconds) => {
        const job = await jobs.claimNextJob(workerId, now, leaseSeconds);
        if (job !== null) claimedJobs.push(job);
        return job;
      },
      completeJob: async (jobId, receipt) => {
        await jobs.completeJob(jobId, receipt);
        controller.abort();
      },
      failJob: (jobId, errorCode, retryAt) => jobs.failJob(jobId, errorCode, retryAt),
    };
    await workerModule.runWorker({
      repository,
      workerId: "shadow-resume-test",
      leaseSeconds: 60,
      pollIntervalMs: 5,
      handler,
    }, controller.signal);

    expect(claimedJobs.map((job) => [job.effectKey, job.attempts])).toEqual([[effectKey, 2]]);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(await reviewedInboundIds(seeded.conversationId)).toEqual([seeded.messageId]);
    expect(await pendingDraftCount(seeded.conversationId)).toBe(1);
    expect(await draftWindowState(seeded.conversationId)).toEqual({
      generation: "1",
      status: "closed",
    });
    const jobState = await pool.query<{ state: string; attempts: number }>(
      "SELECT state, attempts FROM jobs WHERE effect_key=$1",
      [effectKey],
    );
    expect(jobState.rows[0]).toEqual({ state: "succeeded", attempts: 2 });

    // Replaying the same reclaimed job finds the window closed: no second draft.
    await expect(handler({ ...claimedJobs[0]! })).resolves.toBe("stale");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(await reviewedInboundIds(seeded.conversationId)).toEqual([seeded.messageId]);
    expect(await pendingDraftCount(seeded.conversationId)).toBe(1);
  });

  test("a window generating for another generation stays stale for a reclaimed older job", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const fragment = await addFragment(
      seeded.providerContactId,
      "Crema Avocado, cât costă?",
      new Date("2026-10-18T12:00:01.000Z"),
    );
    const generationTwo = await pool.query<{ payload: unknown }>(
      "SELECT payload FROM jobs WHERE effect_key=$1",
      [`generate-shadow-review:${seeded.conversationId}:2`],
    );
    expect(generationTwo.rows[0]).toBeDefined();
    // Job 2 claimed generation 2 and its worker was killed.
    await abandonGeneratingWindow(seeded.conversationId, 2);
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
      acceptedDecision(context.facts.language),
    );
    const handler = createShadowReviewJobHandler(
      pool, { decide }, "synthetic", "synthetic", loadRuntimeKnowledge(process.cwd()),
      undefined, { replyMode: "approval" },
    );

    // The reclaimed job of the superseded generation 1 does not own that claim.
    await expect(
      handler({ ...seeded.shadowJob, attempts: 2 } as JobRecord),
    ).resolves.toBe("stale");
    expect(decide).not.toHaveBeenCalled();
    expect(await draftWindowState(seeded.conversationId)).toEqual({
      generation: "2",
      status: "generating",
    });
    expect(await reviewedInboundIds(seeded.conversationId)).toEqual([]);
    expect(await pendingDraftCount(seeded.conversationId)).toBe(0);

    // The reclaimed job that does own generation 2 resumes it: one draft, for
    // the latest fragment only.
    await handler({ ...shadowJob(generationTwo.rows[0]!.payload), attempts: 2 } as JobRecord);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(await reviewedInboundIds(seeded.conversationId)).toEqual([fragment.messageId]);
    expect(await pendingDraftCount(seeded.conversationId)).toBe(1);
    expect(await draftWindowState(seeded.conversationId)).toEqual({
      generation: "2",
      status: "closed",
    });
  });

  test.each([1, undefined])(
    "a first attempt (attempts=%s) never takes over a window that is already generating",
    async (attempts) => {
      if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
      const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
      await abandonGeneratingWindow(seeded.conversationId, 1);
      const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
        acceptedDecision(context.facts.language),
      );
      const handler = createShadowReviewJobHandler(
        pool, { decide }, "synthetic", "synthetic", loadRuntimeKnowledge(process.cwd()),
        undefined, { replyMode: "approval" },
      );
      const firstAttempt = (
        attempts === undefined ? seeded.shadowJob : { ...seeded.shadowJob, attempts }
      ) as JobRecord;

      await expect(handler(firstAttempt)).resolves.toBe("stale");

      expect(decide).not.toHaveBeenCalled();
      expect(await draftWindowState(seeded.conversationId)).toEqual({
        generation: "1",
        status: "generating",
      });
      expect(await reviewedInboundIds(seeded.conversationId)).toEqual([]);
      expect(await pendingDraftCount(seeded.conversationId)).toBe(0);
    },
  );

  test("a fragment during generation N invalidates N; N+1 alone persists the current draft", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const modelEntered = deferred<void>();
    const releaseModel = deferred<void>();
    let calls = 0;
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      calls += 1;
      if (calls === 1) {
        modelEntered.resolve();
        await releaseModel.promise;
      }
      return acceptedDecision(context.facts.language);
    });
    const handler = createShadowReviewJobHandler(
      pool, { decide }, "synthetic", "synthetic", loadRuntimeKnowledge(process.cwd()),
      undefined, { replyMode: "approval" },
    );

    const generationN = handler(seeded.shadowJob);
    await modelEntered.promise;
    const latest = await addFragment(
      seeded.providerContactId,
      "Crema Avocado, cât costă?",
      new Date("2026-10-18T12:00:01.000Z"),
    );
    const generationTwo = await pool.query<{ payload: unknown; effect_key: string }>(
      "SELECT payload, effect_key FROM jobs WHERE effect_key=$1",
      [`generate-shadow-review:${seeded.conversationId}:2`],
    );
    expect(generationTwo.rows[0]).toEqual({
      payload: { conversationId: seeded.conversationId, generation: 2 },
      effect_key: `generate-shadow-review:${seeded.conversationId}:2`,
    });

    releaseModel.resolve();
    await generationN;
    expect(+(await pool.query("SELECT count(*) FROM shadow_reviews")).rows[0].count).toBe(0);
    expect(+(await pool.query(
      "SELECT count(*) FROM outbound_replies WHERE conversation_id=$1 AND status IN ('pending','approved','retry')",
      [seeded.conversationId],
    )).rows[0].count).toBe(0);

    await handler(shadowJob(generationTwo.rows[0]!.payload));
    const reviews = await pool.query<{ inbound_message_id: string }>(
      "SELECT inbound_message_id FROM shadow_reviews WHERE conversation_id=$1",
      [seeded.conversationId],
    );
    const drafts = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM outbound_replies
       WHERE conversation_id=$1 AND status IN ('pending','approved','retry')`,
      [seeded.conversationId],
    );
    expect(reviews.rows).toEqual([{ inbound_message_id: latest.messageId }]);
    expect(drafts.rows[0]?.count).toBe(1);
    expect(decide).toHaveBeenCalledTimes(2);
  });

  test("persists the running worker knowledge version on the review and pending reply", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const knowledgeVersion = "c".repeat(64);
    await publishRuntimeKnowledgeVersion(pool, knowledgeVersion);
    const handler = createShadowReviewJobHandler(
      pool,
      { decide: async (context) => acceptedDecision(context.facts.language) },
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "approval", knowledgeVersion },
    );

    await handler(seeded.shadowJob);

    const persisted = await pool.query<{
      review_version: string;
      reply_version: string;
      reply_channel: string;
      status: string;
      approved_at: Date | null;
    }>(
      `SELECT review.knowledge_version AS review_version,
              reply.knowledge_version AS reply_version, reply.channel AS reply_channel,
              reply.status, reply.approved_at
       FROM shadow_reviews AS review
       JOIN outbound_replies AS reply
         ON reply.effect_key = 'shadow-review-reply:' || review.id::text
       WHERE review.inbound_message_id = $1`,
      [seeded.messageId],
    );
    expect(persisted.rows).toEqual([
      {
        review_version: knowledgeVersion,
        reply_version: knowledgeVersion,
        reply_channel: "instagram",
        status: "pending",
        approved_at: null,
      },
    ]);
  });

  test("reuses one review per inbound and version, then creates a pending replacement for a new version", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const firstVersion = "a".repeat(64);
    const nextVersion = "b".repeat(64);
    await publishRuntimeKnowledgeVersion(pool, firstVersion);
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
      acceptedDecision(context.facts.language),
    );
    const firstHandler = createShadowReviewJobHandler(
      pool,
      { decide },
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "approval", knowledgeVersion: firstVersion },
    );

    await firstHandler(seeded.shadowJob);
    await firstHandler(seeded.shadowJob);
    expect(decide).toHaveBeenCalledTimes(1);
    const originalReview = await pool.query<{
      id: string;
      knowledge_version: string;
      proposed_reply: string;
    }>(
      `SELECT id, knowledge_version, proposed_reply
       FROM shadow_reviews WHERE inbound_message_id = $1`,
      [seeded.messageId],
    );
    expect(originalReview.rows).toHaveLength(1);
    const originalReply = await pool.query<{ id: string }>(
      `SELECT id FROM outbound_replies WHERE effect_key=$1`,
      [`shadow-review-reply:${originalReview.rows[0]!.id}`],
    );
    expect(originalReply.rows).toHaveLength(1);

    await publishRuntimeKnowledgeVersion(pool, nextVersion);
    await runStaleReplyGuard(originalReply.rows[0]!.id, nextVersion);
    const replacementJob = await pool.query<{ payload: unknown }>(
      `SELECT payload FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'
       AND payload->>'replacementKnowledgeVersion'=$1`,
      [nextVersion],
    );
    expect(replacementJob.rows).toHaveLength(1);
    const replacementHandler = createShadowReviewJobHandler(
      pool,
      { decide },
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "live", knowledgeVersion: nextVersion },
    );
    const replacementPayload = replacementJob.rows[0]!.payload;
    await replacementHandler(shadowJob(replacementPayload));
    await replacementHandler(shadowJob(replacementPayload));

    expect(decide).toHaveBeenCalledTimes(2);
    const reviews = await pool.query<{
      id: string;
      knowledge_version: string;
      proposed_reply: string;
      reply_version: string;
      reply_status: string;
      approved_at: Date | null;
      effect_key: string;
    }>(
      `SELECT review.id, review.knowledge_version, review.proposed_reply,
              reply.knowledge_version AS reply_version, reply.status AS reply_status,
              reply.approved_at, reply.effect_key
       FROM shadow_reviews AS review
       JOIN outbound_replies AS reply
         ON reply.effect_key = 'shadow-review-reply:' || review.id::text
       WHERE review.inbound_message_id = $1
       ORDER BY review.knowledge_version`,
      [seeded.messageId],
    );
    expect(reviews.rows).toEqual([
      {
        id: originalReview.rows[0]!.id,
        knowledge_version: firstVersion,
        proposed_reply: originalReview.rows[0]!.proposed_reply,
        reply_version: firstVersion,
        reply_status: "suppressed",
        approved_at: null,
        effect_key: `shadow-review-reply:${originalReview.rows[0]!.id}`,
      },
      expect.objectContaining({
        knowledge_version: nextVersion,
        reply_version: nextVersion,
        reply_status: "pending",
        approved_at: null,
      }),
    ]);
    expect(reviews.rows[1]?.effect_key).toBe(`shadow-review-reply:${reviews.rows[1]?.id}`);
    expect(reviews.rows[1]?.reply_status).toBe("pending");
    const sendJobs = await pool.query<{ count: string }>(
      `SELECT COUNT(*) FROM jobs
       WHERE job_type = 'SEND_REPLY' AND payload->>'replyId' IN (
         SELECT id::text FROM outbound_replies WHERE conversation_id = $1
       )`,
      [seeded.conversationId],
    );
    expect(sendJobs.rows[0]?.count).toBe("0");
  });

  test("an earlier review alone does not mark an untagged job as a replacement", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const versionA = "a".repeat(64);
    const versionB = "b".repeat(64);
    await publishRuntimeKnowledgeVersion(pool, versionA);
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
      acceptedDecision(context.facts.language),
    );
    const handlerA = createShadowReviewJobHandler(
      pool, { decide }, "synthetic", "synthetic", loadRuntimeKnowledge(process.cwd()), undefined,
      { replyMode: "shadow", knowledgeVersion: versionA },
    );
    await handlerA(seeded.shadowJob);

    await pool.query(
      `UPDATE conversation_draft_windows
       SET generation=2, status='open', due_at=now(), updated_at=now()
       WHERE conversation_id=$1`,
      [seeded.conversationId],
    );
    await publishRuntimeKnowledgeVersion(pool, versionB);
    const handlerB = createShadowReviewJobHandler(
      pool, { decide }, "synthetic", "synthetic", loadRuntimeKnowledge(process.cwd()), undefined,
      { replyMode: "live", knowledgeVersion: versionB },
    );
    await handlerB(shadowJob({ conversationId: seeded.conversationId, generation: 2 }));

    expect(decide).toHaveBeenCalledTimes(2);
    const latestReply = await pool.query<{ knowledge_version: string; status: string }>(
      `SELECT knowledge_version, status FROM outbound_replies
       WHERE effect_key IN (
         SELECT 'shadow-review-reply:'||id::text FROM shadow_reviews
         WHERE inbound_message_id=$1 AND knowledge_version=$2
       )`,
      [seeded.messageId, versionB],
    );
    expect(latestReply.rows).toEqual([{ knowledge_version: versionB, status: "pending" }]);
    const sendJobs = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM jobs
       WHERE job_type='SEND_REPLY' AND payload->>'replyId' IN (
         SELECT id::text FROM outbound_replies
         WHERE effect_key IN (
           SELECT 'shadow-review-reply:'||id::text FROM shadow_reviews
           WHERE inbound_message_id=$1 AND knowledge_version=$2
         )
       )`,
      [seeded.messageId, versionB],
    );
    expect(sendJobs.rows[0]?.count).toBe(1);
  });

  test("different conversations can claim and generate independently", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const first = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const second = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
      acceptedDecision(context.facts.language),
    );
    const handler = createShadowReviewJobHandler(pool, { decide }, "synthetic", "synthetic");

    await Promise.all([handler(first.shadowJob), handler(second.shadowJob)]);

    expect(decide).toHaveBeenCalledTimes(2);
    const rows = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM shadow_reviews WHERE conversation_id = ANY($1::uuid[])",
      [[first.conversationId, second.conversationId]],
    );
    expect(rows.rows[0]?.count).toBe(2);
  });

  test("a page reply arriving during generation closes the window and prevents persistence", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueMetaShadowJob("Crema Avocado, ce variante există?");
    const modelEntered = deferred<void>();
    const releaseModel = deferred<void>();
    let pageReplyVisible = false;
    const decideV3 = vi.fn(async () => {
      if (decideV3.mock.calls.length === 1) {
        modelEntered.resolve();
        await releaseModel.promise;
      }
      return acceptedV3Decision("first_question");
    });
    const pageMessages = vi.fn(async () => pageReplyVisible
      ? [{
          id: "page-reply-after-inbound",
          text: "Am răspuns deja de pe pagină.",
          occurredAt: new Date(seeded.occurredAt.getTime() + 1_000),
          direction: "outbound" as const,
          hasAttachments: false,
        }]
      : []);
    const handler = createV3ShadowHandler(decideV3, { replyMode: "approval", pageMessages });

    const running = handler(seeded.shadowJob);
    await modelEntered.promise;
    pageReplyVisible = true;
    releaseModel.resolve();
    await running;

    const window = await pool.query<{ status: string }>(
      "SELECT status FROM conversation_draft_windows WHERE conversation_id=$1",
      [seeded.conversationId],
    );
    expect(pageMessages).toHaveBeenCalledTimes(2);
    expect(window.rows[0]?.status).toBe("closed");
    expect(+(await pool.query("SELECT count(*) FROM shadow_reviews WHERE conversation_id=$1", [seeded.conversationId])).rows[0].count).toBe(0);
    expect(+(await pool.query("SELECT count(*) FROM outbound_replies WHERE conversation_id=$1", [seeded.conversationId])).rows[0].count).toBe(0);
    expect((await storedStage(seeded.conversationId)).rows[0]?.sales_stage).toBeNull();
    expect(await stageEventCount(seeded.conversationId)).toBe(0);
  });

  test("propagates a page-reply close failure and retries without persisting", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueMetaShadowJob("Crema Avocado, ce variante există?");
    const modelEntered = deferred<void>();
    const releaseModel = deferred<void>();
    let pageReplyVisible = false;
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      modelEntered.resolve();
      await releaseModel.promise;
      return acceptedDecision(context.facts.language);
    });
    const pageMessages = vi.fn(async () => pageReplyVisible
      ? [{
          id: "page-reply-after-inbound",
          text: "Am răspuns deja de pe pagină.",
          occurredAt: new Date(seeded.occurredAt.getTime() + 1_000),
          direction: "outbound" as const,
          hasAttachments: false,
        }]
      : []);
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `task3_fail_page_close_fn_${suffix}`;
    const triggerName = `task3_fail_page_close_${suffix}`;
    await pool.query(
      `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.status = 'closed' THEN RAISE EXCEPTION 'synthetic page close failure'; END IF;
         RETURN NEW;
       END $$`,
    );
    await pool.query(
      `CREATE TRIGGER ${triggerName} BEFORE UPDATE ON conversation_draft_windows
       FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
    );
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "approval", pageMessages },
    );

    const running = handler(seeded.shadowJob);
    await modelEntered.promise;
    pageReplyVisible = true;
    releaseModel.resolve();
    try {
      await expect(running).rejects.toThrow("synthetic page close failure");
    } finally {
      await pool.query(`DROP TRIGGER ${triggerName} ON conversation_draft_windows`);
      await pool.query(`DROP FUNCTION ${functionName}()`);
    }

    const afterFailure = await pool.query<{ status: string }>(
      "SELECT status FROM conversation_draft_windows WHERE conversation_id=$1",
      [seeded.conversationId],
    );
    expect(afterFailure.rows[0]?.status).toBe("open");
    expect(+(await pool.query("SELECT count(*) FROM shadow_reviews WHERE conversation_id=$1", [seeded.conversationId])).rows[0].count).toBe(0);
    await handler(seeded.shadowJob);
    expect(decide).toHaveBeenCalledTimes(1);
    const afterRetry = await pool.query<{ status: string }>(
      "SELECT status FROM conversation_draft_windows WHERE conversation_id=$1",
      [seeded.conversationId],
    );
    expect(afterRetry.rows[0]?.status).toBe("closed");
    expect(+(await pool.query("SELECT count(*) FROM shadow_reviews WHERE conversation_id=$1", [seeded.conversationId])).rows[0].count).toBe(0);
    expect(+(await pool.query("SELECT count(*) FROM outbound_replies WHERE conversation_id=$1", [seeded.conversationId])).rows[0].count).toBe(0);
  });

  test("legacy payloads work only while their inbound message remains the open window anchor", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
      acceptedDecision(context.facts.language),
    );
    const handler = createShadowReviewJobHandler(pool, { decide }, "synthetic", "synthetic");

    await handler(shadowJob({ inboundMessageId: seeded.messageId }));
    expect(decide).toHaveBeenCalledTimes(1);
    await addFragment(
      seeded.providerContactId,
      "Și ce variante există?",
      new Date("2026-10-18T12:00:01.000Z"),
    );
    await handler(shadowJob({ inboundMessageId: seeded.messageId }));

    expect(decide).toHaveBeenCalledTimes(1);
    expect(+(await pool.query("SELECT count(*) FROM shadow_reviews")).rows[0].count).toBe(1);
  });

  test.each([
    ["handoff", "ai_handoff"],
    ["confirm_order", "order_confirmation_requires_operator"],
  ] as const)("maps %s to its exact operator escalation reason", (action, expected) => {
    const reasonForAction = (
      shadowReviewModule as unknown as {
        escalationReasonForAction?: (value: "handoff" | "confirm_order") => string;
      }
    ).escalationReasonForAction;
    expect(reasonForAction).toBeTypeOf("function");
    expect(reasonForAction?.(action)).toBe(expected);
  });

  test.each([
    ["complaint", "complaint", "review_complaint"],
    ["human_request", "human_request", "take_conversation"],
    ["context_has_attachments", "context_has_attachments", "review_attachment_and_reply"],
    ["change_order", "change_order", "review_existing_order"],
    ["logistics", "logistics", "check_delivery_status"],
    ["collaboration", "collaboration", "route_to_owner"],
    ["unsupported_language", "unsupported_language", "reply_manually"],
    ["medical", "medical", "review_sensitive_question"],
    ["order_confirmation_requires_operator", "order_confirmation_requires_operator", "register_order_in_crm"],
    ["validator_failed", "validator_failed", "verify_product_facts_and_reply"],
    ["knowledge_evidence_invalid", "knowledge_evidence_invalid", "verify_product_facts_and_reply"],
    ["contradictory_source", "contradictory_source", "identify_product_and_offer"],
    ["contradictory_offer", "contradictory_offer", "identify_product_and_offer"],
    ["unresolved_context", "unresolved_context", "identify_product_and_offer"],
    ["unverified_origin", "unverified_origin", "identify_product_and_offer"],
    ["unverified_commercial_context", "unresolved_context", "identify_product_and_offer"],
    ["ai_handoff", "ai_handoff", "inspect_conversation"],
    ["unknown", "unknown", "inspect_conversation"],
    ["unrecognized_reason", "unknown", "inspect_conversation"],
  ] as const)("maps operator handoff reason %s to controlled codes", (reason, reasonCode, actionCode) => {
    const mapHandoff = (shadowReviewModule as unknown as {
      operatorHandoffMappingForReason?: (value: string) => {
        reasonCode: string;
        recommendedActionCode: string;
      };
    }).operatorHandoffMappingForReason;
    expect(mapHandoff).toBeTypeOf("function");
    expect(mapHandoff?.(reason)).toEqual({
      reasonCode,
      recommendedActionCode: actionCode,
    });
  });

  test.each([false, true])("includes a sent AI response once in context; provider echo exists: %s", async (includeEcho) => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Crema Avocado, ce variante există?");
    const ownText = "Prețul comunicat pentru crema Avocado este 250 MDL.";
    await pool.query(
      `INSERT INTO outbound_replies
         (conversation_id,recipient_id,body,channel,status,effect_key,provider_message_id,sent_at,created_at)
       VALUES ($1,'synthetic-contact',$2,'instagram','sent',$3,'synthetic-receipt',$4,$5)`,
      [seeded.conversationId, ownText, `synthetic-own-${randomUUID()}`, new Date("2026-10-18T11:30:00Z"), new Date("2026-10-18T11:29:00Z")],
    );
    if (includeEcho) await pool.query(
      `INSERT INTO messages(conversation_id,direction,provider,channel,provider_message_id,body,occurred_at)
       VALUES($1,'outbound','sendpulse','instagram','synthetic-meta-mid',$2,$3)`,
      [seeded.conversationId, ownText, new Date("2026-10-18T11:30:00.500Z")],
    );
    let captured: Parameters<AiModelClient["decide"]>[0] | undefined;
    await createShadowReviewJobHandler(pool, {
      decide: async (context) => { captured = context; return acceptedDecision(context.facts.language); },
    }, "synthetic", "synthetic")(seeded.shadowJob);
    expect(captured?.facts.messages.filter(m => m.role === "assistant" && m.text === ownText)).toHaveLength(1);
  });

  test("never prepares an approval-live reply that claims to confirm an order", () => {
    expect(shouldPrepareApprovalReply({
      action: "confirm_order",
      sendable: true,
    })).toBe(false);
  });

  test("redacts PII, uses ordered grounded context, and persists one idempotent review", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob(
      "Bună, cât costă Crema Avocado? Sună la +373 69 123 456 sau scrie ana@example.md",
    );
    const shadowJob = seeded.shadowJob;
    const messageId = seeded.messageId;
    const conversationId = seeded.conversationId;
    await pool.query(
      "INSERT INTO messages (conversation_id, direction, provider, channel, body, occurred_at, raw_payload) VALUES ($1, 'inbound', 'sendpulse', 'instagram', 'Bună, mă interesează produsul.', $2, '{}'::jsonb), ($1, 'outbound', 'sendpulse', 'instagram', 'Vă pot ajuta.', $3, '{}'::jsonb), ($1, 'outbound', 'sendpulse', 'instagram', 'MESAJ FUTUR DUPĂ INBOUNDUL EVALUAT', $4, '{}'::jsonb)",
      [
        conversationId,
        new Date("2026-10-18T11:00:00.000Z"),
        new Date("2026-10-18T11:30:00.000Z"),
        new Date("2026-10-18T13:00:00.000Z"),
      ],
    );

    let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      capturedContext = context;
      return acceptedDecision(context.facts.language);
    });
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "gpt-6-luna",
      "seller-v1-shadow",
    );

    const firstReceipt = await handler(shadowJob);
    const replayReceipt = await handler(shadowJob);

    expect(firstReceipt).toMatch(/^shadow-review:/);
    expect(replayReceipt).toBe("stale");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(capturedContext?.facts.messages.map((message) => message.text)).toEqual([
      "Bună, mă interesează produsul.",
      "Vă pot ajuta.",
      "Bună, cât costă Crema Avocado? Sună la [redacted-phone] sau scrie [redacted-email]",
    ]);
    expect(capturedContext?.facts.messages.map((message) => message.text)).not.toContain(
      "MESAJ FUTUR DUPĂ INBOUNDUL EVALUAT",
    );
    expect(capturedContext?.selectedOffer).toMatchObject({ sku: "SD40985", price: expect.any(Number) });
    expect(capturedContext?.allowedSkus).toEqual(["SD40985"]);
    expect(capturedContext?.sourceIds).toEqual(expect.arrayContaining([
      "Price!B4:D4", "shadow-universal-rules-v1",
    ]));

    const review = await pool.query<{
      conversation_id: string;
      inbound_message_id: string;
      proposed_reply: string;
      source_ids: string[];
      safety_decision: { action: string };
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
      hard_failure: boolean;
      status: string;
    }>(
      "SELECT conversation_id, inbound_message_id, proposed_reply, source_ids, safety_decision, input_tokens, output_tokens, total_tokens, hard_failure, status FROM shadow_reviews WHERE inbound_message_id = $1",
      [messageId],
    );
    expect(review.rows).toHaveLength(1);
    expect(review.rows[0]).toMatchObject({
      conversation_id: conversationId,
      inbound_message_id: messageId,
      source_ids: expect.arrayContaining(["Price!B4:D4", "shadow-universal-rules-v1"]),
      safety_decision: { action: "reply" },
      input_tokens: 11,
      output_tokens: 5,
      total_tokens: 16,
      hard_failure: false,
      status: "pending_owner_review",
    });

    const usages = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM model_usage WHERE effect_key = $1",
      ["shadow-review:" + messageId],
    );
    expect(usages.rows[0]?.count).toBe(1);
    const sideEffects = await pool.query<{
      orders: number;
      outbound_replies: number;
      other_jobs: number;
    }>(
      "SELECT (SELECT COUNT(*)::int FROM orders) AS orders, (SELECT COUNT(*)::int FROM outbound_replies) AS outbound_replies, (SELECT COUNT(*)::int FROM jobs WHERE job_type NOT IN ('PROCESS_EVENT', 'GENERATE_SHADOW_REVIEW')) AS other_jobs",
    );
    expect(sideEffects.rows[0]).toEqual({
      orders: 0,
      outbound_replies: 0,
      other_jobs: 0,
    });
  });

  test("approval mode hands off unverified commercial context without a generic pending reply", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob("Bună, cât costă?");
    const decide = vi.fn(async () => acceptedDecision("RO"));
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "gpt-6-luna",
      "seller-v1-shadow",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "approval" },
    );

    await handler(seeded.shadowJob);
    await handler(seeded.shadowJob);

    const replies = await pool.query<{
      status: string;
      body: string;
      recipient_id: string;
    }>("SELECT status, body, recipient_id FROM outbound_replies");
    expect(replies.rows).toEqual([]);
    expect(decide).not.toHaveBeenCalled();
    const conversation = await pool.query<{
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date | null;
    }>(
      `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [seeded.conversationId],
    );
    expect(conversation.rows[0]).toMatchObject({
      state: "NEEDS_OPERATOR",
      escalation_reason_code: "ai_handoff",
      human_takeover_at: null,
    });
    expect(conversation.rows[0]?.escalation_requested_at).toBeInstanceOf(Date);
    const sendJobs = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM jobs WHERE job_type = 'SEND_REPLY'",
    );
    expect(sendJobs.rows[0]?.count).toBe(0);
  });

  test("stores deterministic safety handoff as not a hard failure and skips the model", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob(
      "Mă doare și vreau să știu dacă produsul tratează durerea.",
    );
    const decide = vi.fn(async () => acceptedDecision("RO"));
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "gpt-6-luna",
      "seller-v1-shadow",
    );

    await handler(seeded.shadowJob);

    expect(decide).not.toHaveBeenCalled();
    const review = await pool.query<{
      hard_failure: boolean;
      decision: { validatorResult: string };
      safety_decision: { handoffReason: string };
    }>(
      "SELECT hard_failure, decision, safety_decision FROM shadow_reviews WHERE inbound_message_id = $1",
      [seeded.messageId],
    );
    expect(review.rows[0]).toMatchObject({
      hard_failure: false,
      decision: { validatorResult: "not_called_safety_handoff" },
      safety_decision: { handoffReason: "medical" },
    });
  });

  test("approval mode routes a safety handoff to the operator without preparing a reply", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;
    const seeded = await enqueueShadowJob(
      "Mă doare și vreau să știu dacă produsul tratează durerea.",
    );
    const handler = createShadowReviewJobHandler(
      pool,
      { decide: async () => acceptedDecision("RO") },
      "gpt-6-luna",
      "seller-v1-shadow",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "approval" },
    );

    await handler(seeded.shadowJob);

    const conversation = await pool.query<{
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date | null;
    }>(
      `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [seeded.conversationId],
    );
    expect(conversation.rows[0]).toMatchObject({
      state: "NEEDS_OPERATOR",
      escalation_reason_code: "ai_handoff",
      human_takeover_at: null,
    });
    expect(conversation.rows[0]?.escalation_requested_at).toBeInstanceOf(Date);
    const replies = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM outbound_replies",
    );
    expect(replies.rows[0]?.count).toBe(0);
  });

  test("approval mode records order confirmation as the exact operator escalation reason", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob(
      "Confirm comanda pentru Crema Avocado, 1 bucata. Ana Popescu, telefon +37369123456, adresa str. Stefan cel Mare 10, Chisinau.",
    );
    let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      capturedContext = context;
      return { ...acceptedDecision(context.facts.language), action: "confirm_order" as const };
    });
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "approval" },
    );

    await handler(seeded.shadowJob);

    expect(capturedContext?.facts.knownOrder).toMatchObject({
      productName: "Crema Avocado",
      productSku: "SD40985",
      quantity: 1,
    });
    const conversation = await pool.query<{
      state: string;
      escalation_reason_code: string;
      escalation_requested_at: Date;
      human_takeover_at: Date | null;
    }>(
      `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
       FROM conversations WHERE id = $1`,
      [seeded.conversationId],
    );
    expect(conversation.rows[0]).toMatchObject({
      state: "NEEDS_OPERATOR",
      escalation_reason_code: "order_confirmation_requires_operator",
      human_takeover_at: null,
    });
    expect(conversation.rows[0]?.escalation_requested_at).toBeInstanceOf(Date);
    expect(+(await pool.query("SELECT count(*) FROM outbound_replies")).rows[0].count).toBe(0);
  });

  test("SD80939_usage_question_is_decided_by_the_AI_without_forced_handoff", async () => {
    const seeded = await enqueueMetaShadowJob(
      "Cum se folosește Crema dragon?",
      `meta-sd80939-${randomUUID()}`,
      new Date("2026-10-18T12:00:00.000Z"),
      "v4",
    );
    const decideV4 = vi.fn(async () => acceptedV4Decision());
    const { handler } = createV4ShadowHandler(decideV4, { replyMode: "approval" });

    await handler(seeded.shadowJob);

    const review = await pool.query<{
      proposed_reply: string;
      decision: { action: string; handoffReason: string; factsUsed: unknown[] };
    }>(
      "SELECT proposed_reply, decision FROM shadow_reviews WHERE inbound_message_id=$1",
      [seeded.messageId],
    );
    expect(decideV4).toHaveBeenCalledTimes(1);
    expect(review.rows[0]).toMatchObject({
      proposed_reply: "Cu ce vă pot ajuta?",
      decision: { action: "reply", factsUsed: [] },
    });
    expect(+(await pool.query(
      "SELECT count(*) FROM operator_handoffs WHERE source_inbound_message_id=$1",
      [seeded.messageId],
    )).rows[0].count).toBe(0);
    expect(+(await pool.query(
      "SELECT count(*) FROM outbound_replies WHERE conversation_id=$1",
      [seeded.conversationId],
    )).rows[0].count).toBe(1);
  });

  test("SD40985_usage_question_uses_only_the_verified_instruction_with_source_evidence", async () => {
    const seeded = await enqueueMetaShadowJob(
      "Cum se folosește Crema Avocado?",
      `meta-sd40985-${randomUUID()}`,
      new Date("2026-10-18T12:00:00.000Z"),
      "v4",
    );
    const instruction = "Aplică o cantitate moderată pe față și gât, dimineața și/sau seara, pe pielea curățată, și masează ușor până la absorbție completă. Pentru rezultate optime, folosește zilnic.";
    const decideV4 = vi.fn(async () => acceptedV4Decision({
      replyText: instruction,
      evidenceSourceIds: ["Price!B4:D4"],
    }));
    const { handler } = createV4ShadowHandler(decideV4, { replyMode: "approval" });

    await handler(seeded.shadowJob);

    const review = await pool.query<{
      proposed_reply: string;
      decision: { action: string; factsUsed: Array<{ sourceId: string; kind: string; value: string }> };
    }>(
      "SELECT proposed_reply, decision FROM shadow_reviews WHERE inbound_message_id=$1",
      [seeded.messageId],
    );
    expect(decideV4).toHaveBeenCalledTimes(1);
    expect(review.rows[0]).toMatchObject({
      proposed_reply: instruction,
      decision: {
        action: "reply",
        factsUsed: [{ sourceId: "Price!B4:D4", kind: "policy", value: instruction }],
      },
    });
    expect(+(await pool.query(
      "SELECT count(*) FROM outbound_replies WHERE conversation_id=$1 AND status='pending'",
      [seeded.conversationId],
    )).rows[0].count).toBe(1);
  });

  test("fdd3779b_anonymized_multi_product_request_is_decided_by_AI_without_forced_handoff", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    await enableAutomaticOrderRegistration();
    const providerContactId = `meta-fdd3779b-anon-${randomUUID()}`;
    const first = await enqueueMetaShadowJob(
      "2 cu Retinol, 1 cu Colagen",
      providerContactId,
      new Date("2026-10-18T12:00:00.000Z"),
      "v4",
    );
    await processInboundEvent({
      ...sendPulseInboundEvent(
        "Ana Demo, telefon +37360000000, adresa: Chișinău, str. Decebal 10.",
        providerContactId,
        new Date("2026-10-18T12:00:05.000Z"),
      ),
      provider: "meta",
    }, "v4");
    const generation = await pool.query<{ generation: string }>(
      "SELECT generation::text FROM conversation_draft_windows WHERE conversation_id=$1",
      [first.conversationId],
    );
    const latestJob = shadowJob({
      conversationId: first.conversationId,
      generation: Number(generation.rows[0]!.generation),
    });
    const decideV4 = vi.fn(async () => acceptedV4Decision());
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });

    await handler(latestJob);
    await handler(latestJob);

    const review = await pool.query<{
      decision: { action: string; handoffReason: string; validationIssues: Array<{ code: string; detail?: string }> };
    }>(
      "SELECT decision FROM shadow_reviews WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 1",
      [first.conversationId],
    );
    expect(decideV4).toHaveBeenCalledTimes(1);
    expect(review.rows[0]?.decision).toMatchObject({
      action: "reply",
      validationIssues: [],
    });
    expect(+(await pool.query(
      "SELECT count(*) FROM operator_handoffs WHERE conversation_id=$1",
      [first.conversationId],
    )).rows[0].count).toBe(0);
    expect(+(await pool.query(
      "SELECT count(*) FROM orders WHERE conversation_id=$1",
      [first.conversationId],
    )).rows[0].count).toBe(0);
    expect(+(await pool.query(
      "SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER'",
    )).rows[0].count).toBe(0);
    expect(+(await pool.query(
      "SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'",
    )).rows[0].count).toBe(1);
  });

  test("persists one privacy-safe append-only handoff per escalation cycle", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    await pool.query(
      `INSERT INTO runtime_switches (key, enabled)
       VALUES ('AI_INREGISTREAZA_COMENZI', false)
       ON CONFLICT (key) DO UPDATE SET enabled=false`,
    );
    const seeded = await enqueueShadowJob(
      "Confirm comanda pentru Crema Avocado, 1 bucata. Ana Popescu, telefon +37369123456, adresa str. Stefan cel Mare 10, Chisinau.",
    );
    let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
    const handler = createShadowReviewJobHandler(
      pool,
      {
        decide: async (context) => {
          capturedContext = context;
          return { ...acceptedDecision(context.facts.language), action: "confirm_order" };
        },
      },
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "approval" },
    );

    await handler(seeded.shadowJob);

    expect(capturedContext?.facts.knownOrder.productSku).toBe("SD40985");
    const stored = await pool.query<{ handoff: Record<string, unknown> }>(
      `SELECT to_jsonb(handoff) AS handoff FROM operator_handoffs AS handoff
       WHERE conversation_id=$1`,
      [seeded.conversationId],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.handoff).toMatchObject({
      conversation_id: seeded.conversationId,
      source_inbound_message_id: seeded.messageId,
      reason_code: "order_confirmation_requires_operator",
      recommended_action_code: "register_order_in_crm",
      safe_flags: { orderWriteEnabled: false, language: "RO" },
      status: "open",
    });
    const persistedJson = JSON.stringify(stored.rows[0]?.handoff);
    for (const privateValue of [
      "Ana Popescu",
      "+37369123456",
      "str. Stefan cel Mare 10",
      "Chisinau",
      "Confirm comanda pentru Crema Avocado",
      "SD40985",
    ]) {
      expect(persistedJson).not.toContain(privateValue);
    }

    await handler(seeded.shadowJob);
    expect(+(await pool.query(
      "SELECT count(*) FROM operator_handoffs WHERE conversation_id=$1",
      [seeded.conversationId],
    )).rows[0].count).toBe(1);

    await pool.query(
      `UPDATE conversations SET state='AI_ACTIVE', escalation_reason_code=NULL,
         escalation_requested_at=NULL, human_takeover_at=NULL WHERE id=$1`,
      [seeded.conversationId],
    );
    await addFragment(
      seeded.providerContactId,
      "Confirm comanda pentru Crema Avocado, 1 bucata. Ana Popescu, telefon +37369123456, adresa str. Stefan cel Mare 10, Chisinau.",
      new Date("2026-10-18T12:00:05.000Z"),
    );
    const nextWindow = await pool.query<{ generation: string }>(
      "SELECT generation::text FROM conversation_draft_windows WHERE conversation_id=$1",
      [seeded.conversationId],
    );
    await handler(shadowJob({
      conversationId: seeded.conversationId,
      generation: Number(nextWindow.rows[0]!.generation),
    }));
    const cycles = await pool.query<{ source_inbound_message_id: string }>(
      `SELECT source_inbound_message_id FROM operator_handoffs
       WHERE conversation_id=$1 ORDER BY created_at, id`,
      [seeded.conversationId],
    );
    expect(cycles.rows).toHaveLength(2);
    expect(cycles.rows[0]?.source_inbound_message_id).toBe(seeded.messageId);
    expect(cycles.rows[1]?.source_inbound_message_id).not.toBe(seeded.messageId);
  });

  test("marks validator rejection as the hard failure case", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob("Bună, cât costă Crema Avocado?");
    const invalidDecision = vi.fn(async (): Promise<ModelDecision> => ({
      action: "reply",
      language: "RU",
      replyText: "Здравствуйте.",
      factsUsed: [],
      tokenUsage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
    }));
    const handler = createShadowReviewJobHandler(
      pool,
      { decide: invalidDecision },
      "gpt-6-luna",
      "seller-v1-shadow",
    );

    await handler(seeded.shadowJob);

    expect(invalidDecision).toHaveBeenCalledTimes(2);
    const review = await pool.query<{
      hard_failure: boolean;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
      decision: { validatorResult: string };
    }>(
      "SELECT hard_failure, input_tokens, output_tokens, total_tokens, decision FROM shadow_reviews WHERE inbound_message_id = $1",
      [seeded.messageId],
    );
    expect(review.rows[0]).toMatchObject({
      hard_failure: true,
      input_tokens: 20,
      output_tokens: 8,
      total_tokens: 28,
      decision: { validatorResult: "rejected" },
    });
  });

  test("passes active no-offer product sources to v3 without making their SKUs selectable", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const runtimeKnowledge = loadRuntimeKnowledge(process.cwd());
    const saleableCatalog = (await import("../../src/ai/sellerV3.js")).buildCatalog(runtimeKnowledge);
    const activeProducts = runtimeKnowledge.products.filter((product) => product.status === "active");
    const noOfferProduct = activeProducts.find((product) =>
      product.description?.trim() && !saleableCatalog.some((line) => line.sku === product.sku),
    );
    expect(noOfferProduct).toBeDefined();
    if (noOfferProduct === undefined) return;

    const seeded = await enqueueShadowJob("Bună ziua.");
    let capturedInput: SellerV3Input | undefined;
    const decideV3 = vi.fn(async (input: SellerV3Input) => {
      capturedInput = input;
      return acceptedV3Decision("general_question");
    });

    await createV3ShadowHandler(decideV3)(seeded.shadowJob);

    const capturedSources = (capturedInput as unknown as {
      knowledgeSources?: Array<{ sourceId: string; text: string }>;
    } | undefined)?.knowledgeSources;
    expect(capturedSources).toHaveLength(activeProducts.length);
    expect(capturedSources).toContainEqual({
      sourceId: noOfferProduct.sourceId,
      text: noOfferProduct.description,
    });
    expect(capturedInput?.catalog.some((line) => line.sku === noOfferProduct.sku)).toBe(false);
  });

  test("persists accepted product evidence in approval and keeps source metadata out of the customer body", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Cum acționează Crema Avocado?");
    let suppliedInput: Parameters<SellerV3Client["decideV3"]>[0] | undefined;
    const decideV3 = vi.fn(async (input: Parameters<SellerV3Client["decideV3"]>[0]): Promise<SellerV3Decision> => {
      suppliedInput = input;
      const evidence = productEvidence(input);
      return {
        ...acceptedV3Decision("product_question"),
        understanding: {
          productSku: "SD40985",
          quantity: null,
          stage: "product_question",
          customerAlreadyGave: [],
        },
        replyText: "Vă ofer cu plăcere detalii despre acest produs. Doriți să plasați comanda?",
        knowledgeQuotes: [evidence],
      };
    });
    const handler = createV3ShadowHandler(decideV3, { replyMode: "approval" });

    await handler(seeded.shadowJob);

    expect(decideV3).toHaveBeenCalledTimes(1);
    const evidence = productEvidence(suppliedInput!);
    const review = await pool.query<{
      proposed_reply: string;
      decision: { action: string; factsUsed: Array<{ sourceId: string; kind: string; value: string | number }> };
      source_ids: string[];
      status: string;
    }>(
      "SELECT proposed_reply, decision, source_ids, status FROM shadow_reviews WHERE inbound_message_id=$1",
      [seeded.messageId],
    );
    expect(review.rows[0]?.status).toBe("pending_owner_review");
    expect(review.rows[0]?.source_ids).toContain(evidence.sourceId);
    expect(review.rows[0]?.decision.factsUsed).toContainEqual({
      sourceId: evidence.sourceId,
      kind: "product",
      value: evidence.quote,
    });
    const reply = await pool.query<{ status: string; body: string }>(
      "SELECT status, body FROM outbound_replies WHERE effect_key LIKE 'shadow-review-reply:%'",
    );
    expect(reply.rows).toHaveLength(1);
    expect(reply.rows[0]?.status).toBe("pending");
    expect(reply.rows[0]?.body).toBe("Vă ofer cu plăcere detalii despre acest produs. Doriți să plasați comanda?");
    expect(reply.rows[0]?.body).not.toContain(evidence.sourceId);
    expect(reply.rows[0]?.body).not.toContain("knowledgeQuotes");
  });

  test("accepts whitespace-only differences in a product quote", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Cum acționează Crema Avocado?");
    const decideV3 = vi.fn(async (input: Parameters<SellerV3Client["decideV3"]>[0]): Promise<SellerV3Decision> => {
      const evidence = productEvidence(input);
      return {
        ...acceptedV3Decision("product_question"),
        understanding: {
          productSku: "SD40985",
          quantity: null,
          stage: "product_question",
          customerAlreadyGave: [],
        },
        replyText: "Vă pot ajuta cu produsul. Doriți detalii?",
        knowledgeQuotes: [{
          ...evidence,
          quote: evidence.quote.replace(/\s+/gu, "   "),
        }],
      };
    });

    await createV3ShadowHandler(decideV3)(seeded.shadowJob);

    const review = await pool.query<{ decision: { validatorResult: string } }>(
      "SELECT decision FROM shadow_reviews WHERE inbound_message_id=$1",
      [seeded.messageId],
    );
    expect(review.rows[0]?.decision.validatorResult).toBe("accepted");
    expect(+(await pool.query(
      "SELECT count(*) FROM outbound_replies WHERE status='pending'",
    )).rows[0].count).toBe(1);
  });

  test.each(["wrong_source", "altered_word", "missing_quote"] as const)(
    "rejects %s evidence after two attempts without a pending reply or SEND_REPLY and preserves sales stage",
    async (failure) => {
      if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
      const seeded = await enqueueShadowJob("Cum acționează Crema Avocado?");
      await setStoredStage(seeded.conversationId, seeded.messageId, "first_question");
      const decideV3 = vi.fn(async (input: Parameters<SellerV3Client["decideV3"]>[0]): Promise<SellerV3Decision> => {
        const evidence = productEvidence(input);
        const brokenEvidence = failure === "wrong_source"
          ? [{ ...evidence, sourceId: "seller-playbook-v2" }]
          : failure === "altered_word"
            ? [{ ...evidence, quote: evidence.quote.replace(/\p{L}{4,}/u, "altered") }]
            : [];
        return {
          ...acceptedV3Decision("order_complete"),
          understanding: {
            productSku: "SD40985",
            quantity: null,
            stage: "order_complete",
            customerAlreadyGave: [],
          },
          replyText: "Crema Avocado hidratează pielea. Doriți să comandați?",
          knowledgeQuotes: brokenEvidence,
        };
      });

      await createV3ShadowHandler(decideV3, { replyMode: "live" })(seeded.shadowJob);

      expect(decideV3).toHaveBeenCalledTimes(2);
      const review = await pool.query<{
        hard_failure: boolean;
        decision: { action: string; sendable: boolean; handoffReason: string; validationIssues: Array<{ code: string }> };
      }>(
        "SELECT hard_failure, decision FROM shadow_reviews WHERE inbound_message_id=$1",
        [seeded.messageId],
      );
      expect(review.rows[0]).toMatchObject({
        hard_failure: true,
        decision: {
          action: "handoff",
          sendable: false,
          handoffReason: "validator_failed",
          validationIssues: expect.arrayContaining([
            expect.objectContaining({ code: "knowledge_evidence_invalid" }),
          ]),
        },
      });
      expect(+(await pool.query(
        "SELECT count(*) FROM outbound_replies WHERE status='pending'",
      )).rows[0].count).toBe(0);
      expect(+(await pool.query(
        "SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'",
      )).rows[0].count).toBe(0);
      expect((await storedStage(seeded.conversationId)).rows[0]?.sales_stage).toBe("first_question");
    },
  );

  test("retries invalid evidence once and persists only the corrected quote", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Cum acționează Crema Avocado?");
    let acceptedEvidence: { sourceId: string; quote: string } | undefined;
    let attempt = 0;
    const decideV3 = vi.fn(async (input: Parameters<SellerV3Client["decideV3"]>[0]): Promise<SellerV3Decision> => {
      attempt += 1;
      const evidence = productEvidence(input);
      if (attempt === 1) {
        return {
          ...acceptedV3Decision("product_question"),
          understanding: {
            productSku: "SD40985",
            quantity: null,
            stage: "product_question",
            customerAlreadyGave: [],
          },
          replyText: "Crema Avocado hidratează pielea. Doriți să comandați?",
          knowledgeQuotes: [{ ...evidence, sourceId: "seller-playbook-v2" }],
        };
      }
      acceptedEvidence = evidence;
      return {
        ...acceptedV3Decision("product_question"),
        understanding: {
          productSku: "SD40985",
          quantity: null,
          stage: "product_question",
          customerAlreadyGave: [],
        },
        replyText: "Vă ofer cu plăcere detalii despre acest produs. Doriți să plasați comanda?",
        knowledgeQuotes: [evidence],
      };
    });

    await createV3ShadowHandler(decideV3)(seeded.shadowJob);

    expect(decideV3).toHaveBeenCalledTimes(2);
    const review = await pool.query<{
      decision: { validatorResult: string; factsUsed: Array<{ sourceId: string; kind: string; value: string | number }> };
    }>(
      "SELECT decision FROM shadow_reviews WHERE inbound_message_id=$1",
      [seeded.messageId],
    );
    expect(review.rows[0]?.decision.validatorResult).toBe("accepted_after_regeneration");
    expect(review.rows[0]?.decision.factsUsed).toContainEqual({
      sourceId: acceptedEvidence!.sourceId,
      kind: "product",
      value: acceptedEvidence!.quote,
    });
    expect(review.rows[0]?.decision.factsUsed).toHaveLength(2);
    expect(review.rows[0]?.decision.factsUsed).not.toContainEqual(expect.objectContaining({
      sourceId: "seller-playbook-v2",
      value: acceptedEvidence!.quote,
    }));
  });

  test("supplies only approved offer and rules for a uniquely resolved product", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob("Mă interesează Crema Avocado.");
    let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      capturedContext = context;
      return acceptedDecision(context.facts.language);
    });
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "gpt-6-luna",
      "seller-v1-shadow",
      loadRuntimeKnowledge(process.cwd()),
    );

    await handler(seeded.shadowJob);

    expect(capturedContext?.allowedSkus).toEqual(["SD40985"]);
    expect(capturedContext?.facts.knownOrder).toEqual({
      productName: "Crema Avocado",
      productSku: "SD40985",
    });
    expect(capturedContext?.facts.missingOrderFields).not.toContain("productSku");
    expect(capturedContext?.selectedOffer).toMatchObject({
      sku: "SD40985",
      quantity: 1,
      price: expect.any(Number),
      status: "active",
      sourceId: "Price!D5:F5",
    });
    expect(
      capturedContext?.rules.some((rule) => rule.sourceId === "Price!B4:D4"),
    ).toBe(true);
    expect(capturedContext?.rules.map((rule) => rule.sourceId)).not.toContain(
      "Price!B5:D5",
    );
    expect(capturedContext?.sourceIds).toContain("Price!B4:D4");
    expect(capturedContext?.sourceIds).toContain("shadow-universal-rules-v1");
  });

  test("does not select an offer for a canonical name shared by multiple SKUs", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob("Mă interesează Fond de ten BB.");
    let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      capturedContext = context;
      return acceptedDecision(context.facts.language);
    });
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "gpt-6-luna",
      "seller-v1-shadow",
      loadRuntimeKnowledge(process.cwd()),
    );

    await handler(seeded.shadowJob);

    expect(capturedContext).toBeUndefined();
    expect(decide).not.toHaveBeenCalled();
    const review = (await pool.query("SELECT source_ids, decision, safety_decision FROM shadow_reviews WHERE inbound_message_id=$1", [seeded.messageId])).rows[0];
    expect(review.source_ids).toEqual(["shadow-universal-rules-v1", "seller-playbook-v2"]);
    expect(review.decision).toMatchObject({ action: "handoff", sendable: false, handoffReason: "unverified_commercial_context" });
  });

  test("selects the offer matching an explicitly requested quantity of two", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob(
      "Mă interesează Crema Avocado, 2 bucăți.",
    );
    let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      capturedContext = context;
      return acceptedDecision(context.facts.language);
    });
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "gpt-6-luna",
      "seller-v1-shadow",
      loadRuntimeKnowledge(process.cwd()),
    );

    await handler(seeded.shadowJob);

    expect(capturedContext?.facts.knownOrder.quantity).toBe(2);
    expect(capturedContext?.selectedOffer).toMatchObject({
      sku: "SD40985",
      quantity: 2,
      price: expect.any(Number),
      sourceId: "Price!D5:F5",
    });
  });

  test("resolves a numeric SKU while keeping the customer message redacted", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob("Vă rog produsul cu SKU 10139602.");
    let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      capturedContext = context;
      return acceptedDecision(context.facts.language);
    });
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "gpt-6-luna",
      "seller-v1-shadow",
      loadRuntimeKnowledge(process.cwd()),
    );

    await handler(seeded.shadowJob);

    expect(capturedContext?.allowedSkus).toEqual(["10139602"]);
    expect(capturedContext?.facts.knownOrder.productSku).toBe("10139602");
    expect(JSON.stringify(capturedContext?.facts.messages)).not.toContain("10139602");
  });

  test("uses the target inbound contact referral to ground only the shadow review", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob("Cât costă?");
    let requestedContactId: string | undefined;
    let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
    const historyClient = {
      getReferral: async (contactId: string) => {
        requestedContactId = contactId;
        return "120254240346460359";
      },
    };
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      capturedContext = context;
      return acceptedDecision(context.facts.language);
    });
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "gpt-6-luna",
      "seller-v1-shadow",
      loadRuntimeKnowledge(process.cwd()),
      historyClient,
    );

    await handler(seeded.shadowJob);

    expect(requestedContactId).toMatch(/^sendpulse-contact-/);
    expect(capturedContext?.allowedSkus).toEqual(["SD40985"]);
    expect(capturedContext?.facts.knownOrder).toEqual({
      productName: "Crema Avocado",
      productSku: "SD40985",
      quantity: 3,
    });
    expect(capturedContext?.selectedOffer).toMatchObject({
      sku: "SD40985",
      quantity: 3,
      price: 538,
      deliveryIncluded: true,
      sourceId: "ad-route:120254240346460359",
    });
    expect(capturedContext?.sourceIds).toContain("ad-route:120254240346460359");
  });

  test("keeps both Stick variants unresolved in shadow context until the shade is explicit", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob("Cât costă?");
    let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
    const historyClient = {
      getReferral: async (_contactId: string) => "120251174760510361",
    };
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      capturedContext = context;
      return acceptedDecision(context.facts.language);
    });
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "gpt-6-luna",
      "seller-v1-shadow",
      loadRuntimeKnowledge(process.cwd()),
      historyClient,
    );

    await handler(seeded.shadowJob);

    expect(capturedContext?.facts.knownOrder).toEqual({
      productName: "Stick Kakashow",
    });
    expect(capturedContext?.allowedSkus).toEqual(["C435-1", "C435-2"]);
    expect(capturedContext?.selectedOffer).toBeUndefined();
    expect(capturedContext?.availableOffers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sku: "C435-1", price: 269 }),
        expect.objectContaining({ sku: "C435-2", price: 269 }),
      ]),
    );
    expect(capturedContext?.sourceIds).toContain("ad-route:120251174760510361");
  });

  test.each([
    ["Ivory", "1 buc", "C435-1", 269, false],
    ["Natural", "2 buc", "C435-2", 420, true],
  ] as const)(
    "selects the approved Stick SKU and offer after the customer names %s",
    async (shade, quantityText, sku, price, deliveryIncluded) => {
      expect(createShadowReviewJobHandler).toBeTypeOf("function");
      if (createShadowReviewJobHandler === undefined) return;

      const seeded = await enqueueShadowJob(
        `Vreau nuanța ${shade}, ${quantityText}.`,
      );
      let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
      const historyClient = {
        getReferral: async (_contactId: string) => "120251174760510361",
      };
      const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
        capturedContext = context;
        return acceptedDecision(context.facts.language);
      });
      const handler = createShadowReviewJobHandler(
        pool,
        { decide },
        "gpt-6-luna",
        "seller-v1-shadow",
        loadRuntimeKnowledge(process.cwd()),
        historyClient,
      );

      await handler(seeded.shadowJob);

      expect(capturedContext?.facts.knownOrder.productSku).toBe(sku);
      expect(capturedContext?.allowedSkus).toEqual([sku]);
      expect(capturedContext?.selectedOffer).toMatchObject({
        sku,
        price,
        deliveryIncluded,
        sourceId: "ad-route:120251174760510361",
      });
    },
  );

  test("uses conservative resolution when the shadow referral lookup fails", async () => {
    expect(createShadowReviewJobHandler).toBeTypeOf("function");
    if (createShadowReviewJobHandler === undefined) return;

    const seeded = await enqueueShadowJob("Cât costă?");
    let lookupAttempted = false;
    let capturedContext: Parameters<AiModelClient["decide"]>[0] | undefined;
    const historyClient = {
      getReferral: async (_contactId: string) => {
        lookupAttempted = true;
        throw new Error("history unavailable");
      },
    };
    const decide = vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) => {
      capturedContext = context;
      return acceptedDecision(context.facts.language);
    });
    const handler = createShadowReviewJobHandler(
      pool,
      { decide },
      "gpt-6-luna",
      "seller-v1-shadow",
      loadRuntimeKnowledge(process.cwd()),
      historyClient,
    );

    await handler(seeded.shadowJob);

    expect(lookupAttempted).toBe(true);
    expect(capturedContext).toBeUndefined();
    expect(decide).not.toHaveBeenCalled();
    const review = (await pool.query("SELECT source_ids, decision FROM shadow_reviews WHERE inbound_message_id=$1", [seeded.messageId])).rows[0];
    expect(review.source_ids).toEqual(["shadow-universal-rules-v1", "seller-playbook-v2"]);
    expect(review.decision).toMatchObject({ action: "handoff", sendable: false, handoffReason: "unverified_commercial_context" });
  });

  test("legacy vacuum offer plus an unmapped ad goes to operator, never a product clarification", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const seeded = await enqueueShadowJob("Care este prețul?");
    await pool.query(
      `INSERT INTO messages (conversation_id,direction,provider,channel,body,occurred_at)
       VALUES ($1,'outbound','sendpulse','instagram','Dispozitiv vacuum: 590 MDL. Set: 690 MDL.',$2)`,
      [seeded.conversationId, new Date("2026-10-18T11:59:00Z")],
    );
    const decide = vi.fn(async () => ({ ...acceptedDecision("RO"), replyText: "Ce produs vă interesează?" }));
    await createShadowReviewJobHandler(
      pool, { decide }, "synthetic", "synthetic", loadRuntimeKnowledge(process.cwd()),
      { getReferral: async () => "999999999999999999" }, { replyMode: "approval" },
    )(seeded.shadowJob);
    expect(decide).not.toHaveBeenCalled();
    const review = (await pool.query("SELECT decision,safety_decision FROM shadow_reviews WHERE inbound_message_id=$1", [seeded.messageId])).rows[0];
    expect(review.decision).toMatchObject({ action: "handoff", sendable: false, handoffReason: "unverified_commercial_context" });
    expect(review.safety_decision).toMatchObject({ action: "handoff", handoffReason: "unverified_commercial_context" });
    expect((await pool.query("SELECT state FROM conversations WHERE id=$1", [seeded.conversationId])).rows[0]?.state).toBe("NEEDS_OPERATOR");
    expect(+(await pool.query("SELECT count(*) FROM outbound_replies")).rows[0].count).toBe(0);
  });

  test("valid_meta_order_complete_creates_one_pending_approval_without_reply_or_handoff", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const knowledge = loadRuntimeKnowledge(process.cwd());
    const product = knowledge.products.find((candidate) => candidate.sku === "SD40985");
    const offer = knowledge.offers.find(
      (candidate) => candidate.sku === "SD40985" && candidate.quantity === 1 && candidate.status === "active",
    );
    if (product === undefined || offer === undefined) throw new Error("test_product_offer_missing");
    const seeded = await enqueueMetaShadowJob(
      `Da, accept 1 buc la ${offer.price} lei. Sunt Ana Popescu, telefon 060000000. Adresa: Chișinău, str. Decebal 10.`,
    );
    await pool.query(
      `INSERT INTO messages (conversation_id,direction,provider,channel,body,occurred_at)
       VALUES ($1,'outbound','meta','instagram',$2,$3)`,
      [seeded.conversationId, `Oferta pentru 1 buc este ${offer.price} lei.`, new Date(seeded.occurredAt.getTime() - 60_000)],
    );
    const decideV3 = vi.fn(async () => ({
      ...acceptedV3Decision("order_complete"),
      understanding: {
        productSku: product.sku,
        quantity: 1,
        stage: "order_complete" as const,
        customerAlreadyGave: ["name", "phone", "address", "quantity"] as Array<"name" | "phone" | "address" | "quantity">,
      },
      action: "none" as const,
      replyText: "",
    }));

    await createV3ShadowHandler(decideV3, { replyMode: "approval" })(seeded.shadowJob);

    const review = await pool.query<{ decision: { action: string; sendable: boolean } }>(
      "SELECT decision FROM shadow_reviews WHERE inbound_message_id=$1",
      [seeded.messageId],
    );
    const order = await pool.query<{ status: string; total_amount: string; customer_name: string }>(
      `SELECT status, total_amount::text, customer_name FROM orders
       WHERE source='F' AND source_order_id=$1`,
      [`meta:${seeded.messageId}`],
    );
    expect(review.rows[0]?.decision).toMatchObject({ action: "confirm_order", sendable: false });
    expect(order.rows).toEqual([
      { status: "pending_approval", total_amount: offer.price.toFixed(2), customer_name: "Ana Popescu" },
    ]);
    expect(+(await pool.query(
      "SELECT count(*) FROM order_lines WHERE order_id=(SELECT id FROM orders WHERE source_order_id=$1)",
      [`meta:${seeded.messageId}`],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query("SELECT count(*) FROM outbound_replies")).rows[0].count).toBe(0);
    expect(+(await pool.query("SELECT count(*) FROM operator_handoffs")).rows[0].count).toBe(0);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER'")).rows[0].count).toBe(0);
  });

  test("local_delivery_uses_and_persists_the_Meta_profile_name_without_asking_again", async () => {
    const knowledge = loadRuntimeKnowledge(process.cwd());
    const product = knowledge.products.find((candidate) => candidate.sku === "SD40985");
    const offer = knowledge.offers.find(
      (candidate) => candidate.sku === "SD40985" && candidate.quantity === 1 && candidate.status === "active",
    );
    if (product === undefined || offer === undefined) throw new Error("test_product_offer_missing");
    const seeded = await enqueueMetaShadowJob(
      `Da, accept 1 buc la ${offer.price} lei. Telefon 060000000. Adresa: Chișinău, str. Decebal 10.`,
    );
    await pool.query(
      `INSERT INTO messages (conversation_id,direction,provider,channel,body,occurred_at)
       VALUES ($1,'outbound','meta','instagram',$2,$3)`,
      [seeded.conversationId, `Oferta pentru 1 buc este ${offer.price} lei.`, new Date(seeded.occurredAt.getTime() - 60_000)],
    );
    const decideV3 = vi.fn(async (request: SellerV3Input) => {
      expect(request.customerProfileName).toBe("Vera Cernegal");
      return {
        ...acceptedV3Decision("order_complete"),
        understanding: {
          productSku: product.sku,
          quantity: 1,
          stage: "order_complete" as const,
          customerAlreadyGave: ["phone", "address", "quantity"] as Array<"name" | "phone" | "address" | "quantity">,
        },
        action: "none" as const,
        replyText: "",
      };
    });

    await createV3ShadowHandler(decideV3, {
      replyMode: "approval",
      profileNameReader: async () => "Vera Cernegal",
    })(seeded.shadowJob);

    const order = await pool.query<{ customer_name: string }>(
      "SELECT customer_name FROM orders WHERE source_order_id=$1",
      [`meta:${seeded.messageId}`],
    );
    const contact = await pool.query<{ display_name: string | null }>(
      `SELECT contact.display_name FROM conversations
       JOIN contacts AS contact ON contact.id=conversations.contact_id
       WHERE conversations.id=$1`,
      [seeded.conversationId],
    );
    expect(order.rows[0]?.customer_name).toBe("Vera Cernegal");
    expect(contact.rows[0]?.display_name).toBe("Vera Cernegal");
  });

  test("valid_meta_order_complete_in_live_mode_auto_approves_and_queues_registration", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const knowledge = loadRuntimeKnowledge(process.cwd());
    const product = knowledge.products.find((candidate) => candidate.sku === "SD40985");
    const offer = knowledge.offers.find(
      (candidate) => candidate.sku === "SD40985" && candidate.quantity === 1 && candidate.status === "active",
    );
    if (product === undefined || offer === undefined) throw new Error("test_product_offer_missing");
    await pool.query(
      `INSERT INTO runtime_switches (key, enabled)
       VALUES ('AI_INREGISTREAZA_COMENZI', true)
       ON CONFLICT (key) DO UPDATE SET enabled=EXCLUDED.enabled`,
    );
    const seeded = await enqueueMetaShadowJob(
      `Da, accept 1 buc la ${offer.price} lei. Sunt Ana Popescu, telefon 060000000. Adresa: Chișinău, str. Decebal 10.`,
    );
    await pool.query(
      `INSERT INTO messages (conversation_id,direction,provider,channel,body,occurred_at)
       VALUES ($1,'outbound','meta','instagram',$2,$3)`,
      [seeded.conversationId, `Oferta pentru 1 buc este ${offer.price} lei.`, new Date(seeded.occurredAt.getTime() - 60_000)],
    );
    const decideV3 = vi.fn(async () => ({
      ...acceptedV3Decision("order_complete"),
      understanding: {
        productSku: product.sku,
        quantity: 1,
        stage: "order_complete" as const,
        customerAlreadyGave: ["name", "phone", "address", "quantity"] as Array<"name" | "phone" | "address" | "quantity">,
      },
      action: "none" as const,
      replyText: "",
    }));

    await createV3ShadowHandler(decideV3, {
      replyMode: "live",
      autoRegisterOrders: true,
    })(seeded.shadowJob);

    const order = await pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM orders WHERE source='F' AND source_order_id=$1`,
      [`meta:${seeded.messageId}`],
    );
    expect(order.rows[0]?.status).toBe("approved");
    expect((await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM jobs
       WHERE job_type='WRITE_ORDER' AND payload->>'orderId'=$1`,
      [order.rows[0]?.id],
    )).rows[0]?.count).toBe("1");
  });

  test("incomplete_order_complete_hands_off_without_pending_order", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const offer = loadRuntimeKnowledge(process.cwd()).offers.find(
      (candidate) => candidate.sku === "SD40985" && candidate.quantity === 1 && candidate.status === "active",
    );
    if (offer === undefined) throw new Error("test_product_offer_missing");
    const seeded = await enqueueMetaShadowJob(
      `Da, accept 1 buc la ${offer.price} lei. Sunt Ana Popescu, telefon 060000000.`,
    );
    await pool.query(
      `INSERT INTO messages (conversation_id,direction,provider,channel,body,occurred_at)
       VALUES ($1,'outbound','meta','instagram',$2,$3)`,
      [seeded.conversationId, `Oferta pentru 1 buc este ${offer.price} lei.`, new Date(seeded.occurredAt.getTime() - 60_000)],
    );
    const decideV3 = vi.fn(async () => ({
      ...acceptedV3Decision("order_complete"),
      understanding: {
        productSku: "SD40985",
        quantity: 1,
        stage: "order_complete" as const,
        customerAlreadyGave: ["name", "phone", "quantity"] as Array<"name" | "phone" | "address" | "quantity">,
      },
      action: "none" as const,
      replyText: "",
    }));

    await createV3ShadowHandler(decideV3, { replyMode: "approval" })(seeded.shadowJob);

    const review = await pool.query<{ decision: { action: string; sendable: boolean } }>(
      "SELECT decision FROM shadow_reviews WHERE inbound_message_id=$1",
      [seeded.messageId],
    );
    expect(review.rows[0]?.decision).toMatchObject({ action: "handoff", sendable: false });
    expect(+(await pool.query("SELECT count(*) FROM orders WHERE source_order_id=$1", [`meta:${seeded.messageId}`])).rows[0].count).toBe(0);
    expect(+(await pool.query("SELECT count(*) FROM operator_handoffs WHERE conversation_id=$1", [seeded.conversationId])).rows[0].count).toBe(1);
  });

  test("replayed_order_complete_does_not_duplicate_pending_order_or_line", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const knowledge = loadRuntimeKnowledge(process.cwd());
    const offer = knowledge.offers.find(
      (candidate) => candidate.sku === "SD40985" && candidate.quantity === 1 && candidate.status === "active",
    );
    if (offer === undefined) throw new Error("test_product_offer_missing");
    const seeded = await enqueueMetaShadowJob(
      `Da, accept 1 buc la ${offer.price} lei. Sunt Ana Popescu, 060000000. Adresa: Chișinău, str. Decebal 10.`,
    );
    await pool.query(
      `INSERT INTO messages (conversation_id,direction,provider,channel,body,occurred_at)
       VALUES ($1,'outbound','meta','instagram',$2,$3)`,
      [seeded.conversationId, `Oferta pentru 1 buc este ${offer.price} lei.`, new Date(seeded.occurredAt.getTime() - 60_000)],
    );
    const decideV3 = vi.fn(async () => ({
      ...acceptedV3Decision("order_complete"),
      understanding: {
        productSku: "SD40985",
        quantity: 1,
        stage: "order_complete" as const,
        customerAlreadyGave: ["name", "phone", "address", "quantity"] as Array<"name" | "phone" | "address" | "quantity">,
      },
      action: "none" as const,
      replyText: "",
    }));
    const handler = createV3ShadowHandler(decideV3, { replyMode: "approval" });

    await handler(seeded.shadowJob);
    await handler(seeded.shadowJob);

    expect(+(await pool.query("SELECT count(*) FROM orders WHERE source_order_id=$1", [`meta:${seeded.messageId}`])).rows[0].count).toBe(1);
    expect(+(await pool.query(
      "SELECT count(*) FROM order_lines WHERE order_id=(SELECT id FROM orders WHERE source_order_id=$1)",
      [`meta:${seeded.messageId}`],
    )).rows[0].count).toBe(1);
  });

  test("human_owned_complete_v4_order_is_registered_once_without_a_reply", async () => {
    const { seeded } = await seedV4Order(true, true);
    await enableAutomaticOrderRegistration();
    const decideV4 = vi.fn(async () => completeV4OrderDecision());
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });

    await handler(seeded.shadowJob);

    expect(decideV4).toHaveBeenCalledTimes(1);
    const order = await pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM orders WHERE source='F' AND source_order_id=$1",
      [`meta:${seeded.messageId}`],
    );
    expect(order.rows).toEqual([{ id: expect.any(String), status: "approved" }]);
    expect(+(await pool.query(
      "SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER' AND payload->>'orderId'=$1",
      [order.rows[0]?.id],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'")).rows[0].count).toBe(0);
    expect((await pool.query("SELECT state FROM conversations WHERE id=$1", [seeded.conversationId])).rows[0]?.state)
      .toBe("PRELUATA_MANUAL");
    expect((await pool.query(
      "SELECT owner, owner_source FROM conversation_sales_state WHERE conversation_id=$1",
      [seeded.conversationId],
    )).rows[0]).toEqual({ owner: "human", owner_source: "dashboard" });
  });

  test("human_owned_explicit_purchase_with_delivery_data_registers_once_without_a_separate_yes", async () => {
    const knowledge = loadRuntimeKnowledge(process.cwd());
    const offer = knowledge.offers.find(
      (candidate) => candidate.sku === "SD40985" && candidate.quantity === 1 && candidate.status === "active",
    );
    if (offer === undefined) throw new Error("test_product_offer_missing");
    const { seeded } = await seedV4Order(
      true,
      true,
      "Vreau să comand o bucată. Telefon 060000000. Adresa: Chișinău, str. Decebal 10.",
      `Oferta pentru 1 buc. este ${offer.price} lei.`,
    );
    await enableAutomaticOrderRegistration();
    const decideV4 = vi.fn(async () => acceptedV4Decision({
      action: "confirm_order",
      replyText: "",
      intent: "order_complete",
      stage: "order_complete",
    }));
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });

    await handler(seeded.shadowJob);
    await handler(seeded.shadowJob);

    const order = await pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM orders WHERE source='F' AND source_order_id=$1",
      [`meta:${seeded.messageId}`],
    );
    expect(order.rows).toEqual([{ id: expect.any(String), status: "approved" }]);
    expect(+(await pool.query(
      "SELECT count(*) FROM order_lines WHERE order_id=$1",
      [order.rows[0]?.id],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query(
      "SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER' AND payload->>'orderId'=$1",
      [order.rows[0]?.id],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'")).rows[0].count).toBe(0);
  });

  test("human_owned_last_inbound_completes_the_address_and_registers_once_when_the_model_returns_reply", async () => {
    const knowledge = loadRuntimeKnowledge(process.cwd());
    const offer = knowledge.offers.find(
      (candidate) => candidate.sku === "SD40985" && candidate.quantity === 1 && candidate.status === "active",
    );
    if (offer === undefined) throw new Error("test_product_offer_missing");
    const { seeded } = await seedV4Order(
      false,
      true,
      "Vreau să comand o bucată. Telefon 060000000. Adresa: Chișinău, str. Decebal 10.",
      `Oferta pentru 1 buc. este ${offer.price} lei.`,
    );
    await enableAutomaticOrderRegistration();
    const decideV4 = vi.fn(async () => acceptedV4Decision({
      action: "reply",
      replyText: "Confirmați comanda?",
      intent: "order_confirmation",
      stage: "order_complete",
      orderPatch: {
        ...acceptedV4Decision().orderPatch,
        deliveryAddress: "Chișinău, str. Decebal 10",
      },
    }));
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });

    await handler(seeded.shadowJob);
    await handler(seeded.shadowJob);

    const order = await pool.query<{ id: string }>(
      "SELECT id FROM orders WHERE source='F' AND source_order_id=$1",
      [`meta:${seeded.messageId}`],
    );
    expect(order.rows).toHaveLength(1);
    expect(+(await pool.query(
      "SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER' AND payload->>'orderId'=$1",
      [order.rows[0]?.id],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'")).rows[0].count).toBe(0);
  });

  test("a_later_acknowledgement_does_not_register_the_same_v4_purchase_again", async () => {
    const knowledge = loadRuntimeKnowledge(process.cwd());
    const offer = knowledge.offers.find(
      (candidate) => candidate.sku === "SD40985" && candidate.quantity === 1 && candidate.status === "active",
    );
    if (offer === undefined) throw new Error("test_product_offer_missing");
    const { seeded } = await seedV4Order(
      true,
      true,
      "Vreau să comand o bucată. Telefon 060000000. Adresa: Chișinău, str. Decebal 10.",
      `Oferta pentru 1 buc. este ${offer.price} lei.`,
    );
    await enableAutomaticOrderRegistration();
    const decideV4 = vi.fn(async (request: Parameters<SellerV4Client["decideV4"]>[0]) =>
      request.messages.at(-1)?.text === "Mulțumesc"
        ? acceptedV4Decision({ replyText: "Cu drag!", intent: "thanks", stage: "order_complete" })
        : acceptedV4Decision({
            action: "confirm_order",
            replyText: "",
            intent: "order_complete",
            stage: "order_complete",
          }));
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });
    await handler(seeded.shadowJob);

    const acknowledgement = await enqueueMetaShadowJob(
      "Mulțumesc",
      seeded.providerContactId,
      new Date(seeded.occurredAt.getTime() + 5 * 60_000),
      "v4",
    );
    await handler(acknowledgement.shadowJob);

    expect(+(await pool.query(
      "SELECT count(*) FROM orders WHERE conversation_id=$1 AND source='F'",
      [seeded.conversationId],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query(
      "SELECT count(*) FROM orders WHERE source_order_id=$1",
      [`meta:${acknowledgement.messageId}`],
    )).rows[0].count).toBe(0);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER'")).rows[0].count).toBe(1);
  });

  test("a_repeated_model_confirmation_on_a_new_inbound_does_not_duplicate_the_completed_order", async () => {
    const { seeded } = await seedV4Order(true, false, "Vreau să comand o bucată.");
    await enableAutomaticOrderRegistration();
    const decideV4 = vi.fn(async () => completeV4OrderDecision());
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });
    await handler(seeded.shadowJob);

    const repeated = await enqueueMetaShadowJob(
      "Da.",
      seeded.providerContactId,
      new Date(seeded.occurredAt.getTime() + 5 * 60_000),
      "v4",
    );
    await handler(repeated.shadowJob);

    expect(+(await pool.query(
      "SELECT count(*) FROM orders WHERE conversation_id=$1 AND source='F'",
      [seeded.conversationId],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER'")).rows[0].count).toBe(1);
  });

  test("an_explicit_repeat_purchase_creates_a_second_order_in_the_same_conversation", async () => {
    const { seeded } = await seedV4Order(true, false, "Vreau să comand o bucată.");
    await enableAutomaticOrderRegistration();
    const decideV4 = vi.fn(async (request: Parameters<SellerV4Client["decideV4"]>[0]) =>
      request.messages.at(-1)?.text === "Vreau să comand din nou."
        ? acceptedV4Decision({
            action: "reply",
            replyText: "Am notat comanda.",
            intent: "order_confirmation",
            stage: "order_complete",
          })
        : completeV4OrderDecision());
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });
    await handler(seeded.shadowJob);

    const repeated = await enqueueMetaShadowJob(
      "Vreau să comand din nou.",
      seeded.providerContactId,
      new Date(seeded.occurredAt.getTime() + 5 * 60_000),
      "v4",
    );
    await handler(repeated.shadowJob);

    expect(+(await pool.query(
      "SELECT count(*) FROM orders WHERE conversation_id=$1 AND source='F'",
      [seeded.conversationId],
    )).rows[0].count).toBe(2);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER'")).rows[0].count).toBe(2);
  });

  test("human_owned_incomplete_v4_order_creates_no_order_or_reply", async () => {
    const { seeded } = await seedV4Order(false, true);
    await enableAutomaticOrderRegistration();
    const decideV4 = vi.fn(async () => completeV4OrderDecision());
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });

    await handler(seeded.shadowJob);

    expect(+(await pool.query("SELECT count(*) FROM orders WHERE source_order_id=$1", [`meta:${seeded.messageId}`])).rows[0].count)
      .toBe(0);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER'")).rows[0].count).toBe(0);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'")).rows[0].count).toBe(0);
    expect((await pool.query("SELECT state FROM conversations WHERE id=$1", [seeded.conversationId])).rows[0]?.state)
      .toBe("PRELUATA_MANUAL");
  });

  test("page_reply_after_inbound_still_allows_passive_v4_order_capture", async () => {
    const { seeded } = await seedV4Order();
    await enableAutomaticOrderRegistration();
    const decideV4 = vi.fn(async () => completeV4OrderDecision());
    const pageMessages = async () => [{
      id: "page-reply-after-order-inbound",
      text: "Am răspuns deja de pe pagină.",
      occurredAt: new Date(seeded.occurredAt.getTime() + 1_000),
      direction: "outbound" as const,
      hasAttachments: false,
    }];
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
      pageMessages,
    });

    await handler(seeded.shadowJob);

    const order = await pool.query<{ id: string }>(
      "SELECT id FROM orders WHERE source='F' AND source_order_id=$1",
      [`meta:${seeded.messageId}`],
    );
    expect(decideV4).toHaveBeenCalledTimes(1);
    expect(order.rows).toHaveLength(1);
    expect(+(await pool.query(
      "SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER' AND payload->>'orderId'=$1",
      [order.rows[0]?.id],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'")).rows[0].count).toBe(0);
  });

  test("captures_v4_order_when_owner_changes_during_model_without_sending_a_reply", async () => {
    const { seeded } = await seedV4Order();
    await enableAutomaticOrderRegistration();
    const manualTakeover = createManualTakeoverService(pool);
    const decideV4 = vi.fn(async () => {
      await manualTakeover.takeOverConversation(
        seeded.conversationId,
        new Date(Date.now() + 60_000),
        "dashboard",
      );
      return completeV4OrderDecision();
    });
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });

    await handler(seeded.shadowJob);

    const orders = await pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM orders WHERE source='F' AND source_order_id=$1",
      [`meta:${seeded.messageId}`],
    );
    expect(decideV4).toHaveBeenCalledTimes(1);
    expect(orders.rows).toEqual([{ id: expect.any(String), status: "approved" }]);
    expect(+(await pool.query(
      "SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER' AND payload->>'orderId'=$1",
      [orders.rows[0]?.id],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'")).rows[0].count)
      .toBe(0);
    expect((await pool.query("SELECT state FROM conversations WHERE id=$1", [seeded.conversationId])).rows[0]?.state)
      .toBe("PRELUATA_MANUAL");
    expect((await pool.query(
      "SELECT owner, owner_source FROM conversation_sales_state WHERE conversation_id=$1",
      [seeded.conversationId],
    )).rows[0]).toEqual({ owner: "human", owner_source: "dashboard" });
  });

  test("replaying_human_owned_v4_order_keeps_one_order_and_one_write_job", async () => {
    const { seeded } = await seedV4Order(true, true);
    await enableAutomaticOrderRegistration();
    const decideV4 = vi.fn(async () => completeV4OrderDecision());
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });

    await handler(seeded.shadowJob);
    await handler(seeded.shadowJob);

    const order = await pool.query<{ id: string }>(
      "SELECT id FROM orders WHERE source='F' AND source_order_id=$1",
      [`meta:${seeded.messageId}`],
    );
    expect(order.rows).toHaveLength(1);
    expect(+(await pool.query(
      "SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER' AND payload->>'orderId'=$1",
      [order.rows[0]?.id],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'")).rows[0].count).toBe(0);
  });

  test("ai_owned_v4_complete_order_keeps_the_existing_registration_path", async () => {
    const { seeded } = await seedV4Order();
    await enableAutomaticOrderRegistration();
    const decideV4 = vi.fn(async () => completeV4OrderDecision());
    const { handler } = createV4ShadowHandler(decideV4, {
      replyMode: "live",
      autoRegisterOrders: true,
    });

    await handler(seeded.shadowJob);

    const order = await pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM orders WHERE source='F' AND source_order_id=$1",
      [`meta:${seeded.messageId}`],
    );
    expect(order.rows).toEqual([{ id: expect.any(String), status: "approved" }]);
    expect(+(await pool.query(
      "SELECT count(*) FROM jobs WHERE job_type='WRITE_ORDER' AND payload->>'orderId'=$1",
      [order.rows[0]?.id],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query("SELECT count(*) FROM jobs WHERE job_type='SEND_REPLY'")).rows[0].count).toBe(0);
  });

  test("acknowledgement_reclassified_as_order_complete_does_not_create_a_new_order", async () => {
    if (createShadowReviewJobHandler === undefined) throw new Error("handler missing");
    const knowledge = loadRuntimeKnowledge(process.cwd());
    const offer = knowledge.offers.find(
      (candidate) => candidate.sku === "SD40985" && candidate.quantity === 1 && candidate.status === "active",
    );
    if (offer === undefined) throw new Error("test_product_offer_missing");
    const first = await enqueueMetaShadowJob(
      `Da, accept 1 buc la ${offer.price} lei. Sunt Ana Popescu, 060000000. Adresa: Chișinău, str. Decebal 10.`,
    );
    await pool.query(
      `INSERT INTO messages (conversation_id,direction,provider,channel,body,occurred_at)
       VALUES ($1,'outbound','meta','instagram',$2,$3)`,
      [first.conversationId, `Oferta pentru 1 buc este ${offer.price} lei.`, new Date(first.occurredAt.getTime() - 60_000)],
    );
    const decideV3 = vi.fn(async () => ({
      ...acceptedV3Decision("order_complete"),
      understanding: {
        productSku: "SD40985",
        quantity: 1,
        stage: "order_complete" as const,
        customerAlreadyGave: ["name", "phone", "address", "quantity"] as Array<"name" | "phone" | "address" | "quantity">,
      },
      action: "none" as const,
      replyText: "",
    }));
    const handler = createV3ShadowHandler(decideV3, { replyMode: "approval" });
    await handler(first.shadowJob);

    const acknowledgement = await enqueueMetaShadowJob(
      "Mulțumesc",
      first.providerContactId,
      new Date(first.occurredAt.getTime() + 5 * 60_000),
    );
    await handler(acknowledgement.shadowJob);

    expect(+(await pool.query(
      "SELECT count(*) FROM orders WHERE conversation_id=$1 AND source='F'",
      [first.conversationId],
    )).rows[0].count).toBe(1);
    expect(+(await pool.query(
      "SELECT count(*) FROM orders WHERE source_order_id=$1",
      [`meta:${acknowledgement.messageId}`],
    )).rows[0].count).toBe(0);
  });
});
