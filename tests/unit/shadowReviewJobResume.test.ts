import { describe, expect, test, vi } from "vitest";
import type { Pool, PoolClient } from "pg";

import { loadRuntimeKnowledge } from "../../src/ai/runtimeKnowledge.js";
import type { AiModelClient, ModelDecision } from "../../src/ai/types.js";
import type { JobRecord } from "../../src/queue/types.js";
import { createShadowReviewJobHandler } from "../../src/workers/shadowReviewJob.js";

// C-2: a worker killed while generating leaves the conversation window in
// `generating`. These tests run the real handler against an in-memory fake of
// the few tables it touches, so the resume decision is exercised without
// PostgreSQL. The SQL itself is covered by tests/integration.

type WindowStatus = "open" | "generating" | "closed";

const KNOWLEDGE_VERSION = "a".repeat(64);
const CONVERSATION_ID = "00000000-0000-4000-8000-000000000001";
const INBOUND_ID = "00000000-0000-4000-8000-0000000000a1";
const CUSTOMER_TEXT = "Crema Avocado, ce variante există?";
const OCCURRED_AT = new Date("2026-10-18T12:00:00.000Z");

const knowledge = loadRuntimeKnowledge(process.cwd());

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

function createFakeDatabase(initial: {
  generation: number;
  status: WindowStatus;
  existingReviewId?: string;
}) {
  const window = {
    generation: initial.generation,
    status: initial.status,
    dueAt: new Date("2020-01-01T00:00:00.000Z"),
  };
  const reviewIds: string[] =
    initial.existingReviewId === undefined ? [] : [initial.existingReviewId];
  const claims: Array<{ resume: boolean; claimed: boolean }> = [];
  const statements: string[] = [];
  let outboundReplies = 0;
  let nextReview = 1;

  const empty = { rows: [] as unknown[], rowCount: 0 };
  const withRows = (rows: unknown[]) => ({ rows, rowCount: rows.length });

  async function run(rawSql: string, params: readonly unknown[] = []) {
    const sql = rawSql.replace(/\s+/g, " ").trim();
    statements.push(sql);

    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return empty;
    if (sql.includes("FROM runtime_knowledge_state")) {
      return withRows([{ knowledge_version: KNOWLEDGE_VERSION }]);
    }
    if (sql.startsWith("SELECT") && sql.includes("FROM conversation_draft_windows")) {
      return withRows([
        {
          generation: String(window.generation),
          status: window.status,
          due_at: window.dueAt,
          latest_inbound_message_id: INBOUND_ID,
        },
      ]);
    }
    if (sql.startsWith("UPDATE conversation_draft_windows SET status = 'generating'")) {
      // Mirrors claimDraftWindow: exact generation, open (or generating when
      // the caller resumes its own abandoned claim), and due.
      const resume = params[3] === true;
      const claimed =
        Number(params[1]) === window.generation &&
        (window.status === "open" || (resume && window.status === "generating")) &&
        window.dueAt.getTime() <= (params[2] as Date).getTime();
      if (claimed) window.status = "generating";
      claims.push({ resume, claimed });
      return claimed ? withRows([{ conversation_id: CONVERSATION_ID }]) : empty;
    }
    if (
      sql.startsWith("UPDATE conversation_draft_windows SET status = 'closed'") &&
      sql.includes("AND status = 'generating'")
    ) {
      if (Number(params[1]) === window.generation && window.status === "generating") {
        window.status = "closed";
      }
      return empty;
    }
    if (sql.startsWith("UPDATE conversation_draft_windows SET status = 'open'")) {
      const reopened =
        Number(params[1]) === window.generation && window.status === "generating";
      if (reopened) window.status = "open";
      return reopened ? withRows([{ conversation_id: CONVERSATION_ID }]) : empty;
    }
    if (sql.startsWith("SELECT state FROM conversations")) {
      return withRows([{ state: "AI_ACTIVE" }]);
    }
    if (sql.startsWith("SELECT pg_advisory_xact_lock")) return withRows([{}]);
    if (sql.startsWith("SELECT id FROM shadow_reviews")) {
      return withRows(reviewIds.map((id) => ({ id })));
    }
    if (sql.includes("FROM messages") && sql.includes("FOR SHARE")) {
      return withRows([
        {
          id: INBOUND_ID,
          conversation_id: CONVERSATION_ID,
          provider: "sendpulse",
          channel: "instagram",
          body: CUSTOMER_TEXT,
          raw_payload: {
            channel: "instagram",
            direction: "inbound",
            providerContactId: "contact-1",
            providerMessageId: "message-1",
            text: CUSTOMER_TEXT,
          },
          occurred_at: OCCURRED_AT,
          created_at: OCCURRED_AT,
        },
      ]);
    }
    if (sql.startsWith("WITH target AS")) {
      return withRows([
        {
          id: INBOUND_ID,
          direction: "inbound",
          body: CUSTOMER_TEXT,
          occurred_at: OCCURRED_AT,
          created_at: OCCURRED_AT,
        },
      ]);
    }
    if (sql.startsWith("INSERT INTO shadow_reviews")) {
      const id = `review-${nextReview}`;
      nextReview += 1;
      reviewIds.push(id);
      return withRows([{ id }]);
    }
    if (sql.startsWith("INSERT INTO model_usage")) return empty;
    if (sql.startsWith("UPDATE outbound_replies SET status = 'suppressed'")) return empty;
    if (sql.startsWith("INSERT INTO outbound_replies")) {
      outboundReplies += 1;
      return withRows([{ id: "reply-1" }]);
    }
    throw new Error(`Unexpected SQL in the fake database: ${sql}`);
  }

  const client = { query: vi.fn(run), release: vi.fn() } as unknown as PoolClient;
  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(run),
  } as unknown as Pool;

  return {
    pool,
    claims,
    get status() {
      return window.status;
    },
    get generation() {
      return window.generation;
    },
    get reviews() {
      return reviewIds.length;
    },
    get drafts() {
      return outboundReplies;
    },
    mutations: () => statements.filter((sql) => /^(UPDATE|INSERT)/.test(sql)),
  };
}

function shadowJob(generation: number, attempts: number | undefined): JobRecord {
  return {
    id: "job-1",
    jobType: "GENERATE_SHADOW_REVIEW",
    payload: { conversationId: CONVERSATION_ID, generation },
    effectKey: `generate-shadow-review:${CONVERSATION_ID}:${generation}`,
    ...(attempts === undefined ? {} : { attempts }),
  } as JobRecord;
}

function createHandler(
  database: ReturnType<typeof createFakeDatabase>,
  decide: AiModelClient["decide"],
) {
  return createShadowReviewJobHandler(
    database.pool,
    { decide },
    "synthetic",
    "synthetic",
    knowledge,
    undefined,
    { replyMode: "approval", knowledgeVersion: KNOWLEDGE_VERSION },
  );
}

function acceptingModel() {
  return vi.fn(async (context: Parameters<AiModelClient["decide"]>[0]) =>
    acceptedDecision(context.facts.language),
  );
}

describe("GENERATE_SHADOW_REVIEW resumes a window abandoned by a killed worker (C-2)", () => {
  test("a reclaimed job resumes its own generating window and persists exactly one draft", async () => {
    const database = createFakeDatabase({ generation: 3, status: "generating" });
    const decide = acceptingModel();
    const handler = createHandler(database, decide);

    await expect(handler(shadowJob(3, 2))).resolves.toBe("shadow-review:review-1");

    expect(database.claims).toEqual([{ resume: true, claimed: true }]);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(database.reviews).toBe(1);
    expect(database.drafts).toBe(1);
    expect(database.status).toBe("closed");

    // Running the same reclaimed job again finds the window closed: no second
    // model call, review or draft.
    await expect(handler(shadowJob(3, 2))).resolves.toBe("stale");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(database.reviews).toBe(1);
    expect(database.drafts).toBe(1);
  });

  test("a window generating for another generation stays stale and untouched", async () => {
    const database = createFakeDatabase({ generation: 4, status: "generating" });
    const decide = acceptingModel();
    const handler = createHandler(database, decide);

    await expect(handler(shadowJob(3, 2))).resolves.toBe("stale");

    expect(database.claims).toEqual([]);
    expect(database.mutations()).toEqual([]);
    expect(decide).not.toHaveBeenCalled();
    expect(database.status).toBe("generating");
    expect(database.generation).toBe(4);
    expect(database.reviews).toBe(0);
    expect(database.drafts).toBe(0);
  });

  test.each([1, undefined])(
    "a first attempt (attempts=%s) never takes over a window that is already generating",
    async (attempts) => {
      const database = createFakeDatabase({ generation: 3, status: "generating" });
      const decide = acceptingModel();
      const handler = createHandler(database, decide);

      await expect(handler(shadowJob(3, attempts))).resolves.toBe("stale");

      expect(database.claims).toEqual([]);
      expect(database.mutations()).toEqual([]);
      expect(decide).not.toHaveBeenCalled();
      expect(database.status).toBe("generating");
      expect(database.reviews).toBe(0);
    },
  );

  test("a retried job finds a closed window stale and creates no second draft", async () => {
    const database = createFakeDatabase({
      generation: 3,
      status: "closed",
      existingReviewId: "review-existing",
    });
    const decide = acceptingModel();
    const handler = createHandler(database, decide);

    await expect(handler(shadowJob(3, 2))).resolves.toBe("stale");

    expect(database.claims).toEqual([]);
    expect(database.mutations()).toEqual([]);
    expect(decide).not.toHaveBeenCalled();
    expect(database.reviews).toBe(1);
    expect(database.drafts).toBe(0);
  });

  test("a resumed claim whose review already exists completes the window without a model call or second draft", async () => {
    const database = createFakeDatabase({
      generation: 3,
      status: "generating",
      existingReviewId: "review-existing",
    });
    const decide = acceptingModel();
    const handler = createHandler(database, decide);

    await expect(handler(shadowJob(3, 2))).resolves.toBe("shadow-review:review-existing");

    expect(database.claims).toEqual([{ resume: true, claimed: true }]);
    expect(decide).not.toHaveBeenCalled();
    expect(database.reviews).toBe(1);
    expect(database.drafts).toBe(0);
    expect(database.status).toBe("closed");
  });

  test("a resumed attempt that fails reopens the window for the next retry", async () => {
    const database = createFakeDatabase({ generation: 3, status: "generating" });
    const decide = vi.fn(async () => {
      throw new Error("synthetic model failure");
    });
    const handler = createHandler(database, decide);

    await expect(handler(shadowJob(3, 2))).rejects.toThrow("synthetic model failure");

    expect(database.claims).toEqual([{ resume: true, claimed: true }]);
    expect(database.status).toBe("open");
    expect(database.reviews).toBe(0);
    expect(database.drafts).toBe(0);
  });
});
