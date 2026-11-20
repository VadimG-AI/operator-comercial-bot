import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { loadRuntimeKnowledge } from "../../src/ai/runtimeKnowledge.js";
import { computeKnowledgeVersion } from "../../src/ai/knowledgeVersion.js";
import type { AiModelClient, ModelDecision } from "../../src/ai/types.js";
import type { SendPulseHistoryMessage } from "../../src/channels/sendpulse/historyClient.js";
import { createEventRepository } from "../../src/db/eventRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import { publishRuntimeKnowledgeVersion } from "../../src/control/knowledgeVersionGuard.js";
import type { JobRecord } from "../../src/queue/types.js";
import { createProcessEventJobHandler } from "../../src/workers/processEventJob.js";
import { createShadowReviewJobHandler } from "../../src/workers/shadowReviewJob.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const events = createEventRepository(pool);

beforeAll(async () => {
  await runMigrations(pool);
  await publishRuntimeKnowledgeVersion(pool, computeKnowledgeVersion(process.cwd()));
});

afterAll(async () => {
  await pool.end();
});

async function ingestMeta(text: string, occurredAt: Date, adId?: string): Promise<{
  inboundId: string;
  contactId: string;
  conversationId: string;
  generation: number;
}> {
  const contactId = `psid-${randomUUID()}`;
  const mid = `m_${randomUUID()}`;
  await events.ingestEvent({
    provider: "meta",
    providerEventId: `111:messenger:${mid}`,
    eventType: "message.inbound",
    occurredAt,
    payload: {
      channel: "messenger",
      direction: "inbound",
      providerContactId: contactId,
      providerMessageId: mid,
      text,
      hasAttachments: false,
      pageId: "111",
      raw: {},
      ...(adId === undefined ? {} : { referral: { source: "ADS", type: "OPEN_THREAD", ad_id: adId } }),
    },
  });
  const stored = await pool.query<{ id: string }>(
    "SELECT id FROM inbound_events WHERE provider = 'meta' AND provider_event_id = $1",
    [`111:messenger:${mid}`],
  );
  await createProcessEventJobHandler(pool, { shadowEnabled: true })({
    jobType: "PROCESS_EVENT",
    payload: { inboundEventId: stored.rows[0]!.id },
  } as unknown as JobRecord);
  const message = await pool.query<{ id: string }>(
    "SELECT id FROM messages WHERE provider_message_id = $1",
    [mid],
  );
  const draftWindow = await pool.query<{ conversation_id: string; generation: string }>(
    `SELECT conversation_id, generation::text FROM conversation_draft_windows
     WHERE latest_inbound_message_id = $1`,
    [message.rows[0]!.id],
  );
  return {
    inboundId: message.rows[0]!.id,
    contactId,
    conversationId: draftWindow.rows[0]!.conversation_id,
    generation: Number(draftWindow.rows[0]!.generation),
  };
}

const priceDecision: ModelDecision = {
  action: "reply",
  language: "RO",
  replyText: "Doriți să plasăm comanda sau mai aveți nevoie de detalii?",
  factsUsed: [],
  tokenUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

function handlerWith(pageMessages: (contactId: string) => Promise<SendPulseHistoryMessage[]>) {
  const decide = vi.fn(async (_context: Parameters<AiModelClient["decide"]>[0]) => priceDecision);
  const client: AiModelClient = { decide };
  return {
    decide,
    handler: createShadowReviewJobHandler(
      pool,
      client,
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "approval", pageMessages },
    ),
  };
}

function shadowJob(conversationId: string, generation: number): JobRecord {
  return {
    jobType: "GENERATE_SHADOW_REVIEW",
    payload: { conversationId, generation },
  } as unknown as JobRecord;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("Meta drafts and the ad's automatic answer", () => {
  test("no draft when the ad already answered, but both follow-ups are scheduled", async () => {
    const at = new Date(Date.now() - 60_000);
    const { inboundId, conversationId, generation } = await ingestMeta("Cât costă ME1010?", at);
    const { decide, handler } = handlerWith(async () => [
      {
        id: "graph:m_auto",
        providerMessageId: "m_auto",
        text: "Cremă intensivă pentru mâini și picioare. Preț special: 1 bucată – 265 lei",
        occurredAt: new Date(at.getTime() + 2_000),
        direction: "outbound",
        hasAttachments: false,
      },
    ]);

    await handler(shadowJob(conversationId, generation));

    const replies = await pool.query(
      `SELECT 1 FROM outbound_replies AS reply JOIN messages AS message
         ON message.conversation_id = reply.conversation_id
       WHERE message.id = $1`,
      [inboundId],
    );
    expect(replies.rowCount).toBe(0);
    const followUps = await pool.query<{ next_attempt_at: Date }>(
      "SELECT next_attempt_at FROM jobs WHERE job_type = 'FOLLOW_UP' AND payload->>'inboundMessageId' = $1 ORDER BY next_attempt_at",
      [inboundId],
    );
    expect(followUps.rows.map((row) => Math.round((row.next_attempt_at.getTime() - at.getTime()) / 3600_000)))
      .toEqual([2, 23]);
    expect(decide).not.toHaveBeenCalled();
  });

  test("a page reply arriving after model start still schedules both follow-ups without a second model call", async () => {
    const at = new Date(Date.now() - 60_000);
    const { inboundId, contactId, conversationId, generation } = await ingestMeta("Cât costă ME1010?", at);
    const modelEntered = deferred<void>();
    const releaseModel = deferred<void>();
    let pageReplyVisible = false;
    const decide = vi.fn(async (_context: Parameters<AiModelClient["decide"]>[0]) => {
      modelEntered.resolve();
      await releaseModel.promise;
      return priceDecision;
    });
    const client: AiModelClient = { decide };
    const pageMessages = vi.fn(async () => pageReplyVisible
      ? [{
          id: "graph:m_auto_after_inbound",
          providerMessageId: "m_auto_after_inbound",
          text: "Cremă intensivă pentru mâini și picioare. Preț special: 1 bucată – 265 lei",
          occurredAt: new Date(at.getTime() + 2_000),
          direction: "outbound" as const,
          hasAttachments: false,
        }]
      : []);
    const handler = createShadowReviewJobHandler(
      pool,
      client,
      "synthetic",
      "synthetic",
      loadRuntimeKnowledge(process.cwd()),
      undefined,
      { replyMode: "approval", pageMessages },
    );

    const running = handler(shadowJob(conversationId, generation));
    await modelEntered.promise;
    pageReplyVisible = true;
    releaseModel.resolve();
    await running;

    const replies = await pool.query(
      `SELECT 1 FROM outbound_replies AS reply JOIN messages AS message
         ON message.conversation_id = reply.conversation_id
       WHERE message.id = $1`,
      [inboundId],
    );
    expect(replies.rowCount).toBe(0);
    const followUps = await pool.query<{ next_attempt_at: Date }>(
      "SELECT next_attempt_at FROM jobs WHERE job_type = 'FOLLOW_UP' AND payload->>'inboundMessageId' = $1 ORDER BY next_attempt_at",
      [inboundId],
    );
    expect(followUps.rows.map((row) => Math.round((row.next_attempt_at.getTime() - at.getTime()) / 3600_000)))
      .toEqual([2, 23]);
    expect(decide).toHaveBeenCalledOnce();
  });

  test("the model sees the ad's earlier answer as an assistant message", async () => {
    const at = new Date(Date.now() - 60_000);
    const { conversationId, generation } = await ingestMeta("Mulțumesc", at, "120249496864330361");
    const { decide, handler } = handlerWith(async () => [
      {
        id: "graph:m_auto",
        providerMessageId: "m_auto",
        text: "Preț special: 1 bucată – 265 lei, 2 bucăți – 450 lei",
        occurredAt: new Date(at.getTime() - 30_000),
        direction: "outbound",
        hasAttachments: false,
      },
      {
        id: "graph:m_sys",
        providerMessageId: "m_sys",
        text: "Your AI agent transferred this chat to you.",
        occurredAt: new Date(at.getTime() - 20_000),
        direction: "outbound",
        hasAttachments: false,
      },
    ]);

    await handler(shadowJob(conversationId, generation));

    const context = decide.mock.calls[0]![0]!;
    expect(context.facts.messages).toEqual([
      { role: "assistant", text: "Preț special: 1 bucată – 265 lei, 2 bucăți – 450 lei" },
      { role: "customer", text: "Mulțumesc" },
    ]);
  });

  test("the Meta draft waits 8 seconds so the ad's automatic answer is visible", async () => {
    const { inboundId } = await ingestMeta("Pret?", new Date());
    const queued = await pool.query<{ delay: number }>(
      `SELECT extract(epoch FROM job.next_attempt_at - job.created_at)::float AS delay
       FROM jobs AS job
       JOIN conversation_draft_windows AS draft_window
         ON draft_window.conversation_id::text = job.payload->>'conversationId'
        AND draft_window.generation::text = job.payload->>'generation'
       WHERE job.job_type = 'GENERATE_SHADOW_REVIEW'
         AND draft_window.latest_inbound_message_id = $1`,
      [inboundId],
    );
    expect(queued.rows[0]!.delay).toBeGreaterThanOrEqual(7.5);
  });
});
