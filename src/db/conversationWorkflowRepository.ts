import type { PoolClient } from "pg";

export type OperatorHandoffReasonCode =
  | "complaint"
  | "human_request"
  | "context_has_attachments"
  | "change_order"
  | "logistics"
  | "collaboration"
  | "unsupported_language"
  | "medical"
  | "order_confirmation_requires_operator"
  | "validator_failed"
  | "knowledge_evidence_invalid"
  | "contradictory_source"
  | "contradictory_offer"
  | "unresolved_context"
  | "unverified_origin"
  | "ai_handoff"
  | "unknown";

export type RecommendedActionCode =
  | "review_complaint"
  | "take_conversation"
  | "review_attachment_and_reply"
  | "review_existing_order"
  | "check_delivery_status"
  | "route_to_owner"
  | "reply_manually"
  | "review_sensitive_question"
  | "register_order_in_crm"
  | "verify_product_facts_and_reply"
  | "identify_product_and_offer"
  | "inspect_conversation";

const SAFE_FLAG_BOOLEAN_KEYS = [
  "urgent",
  "hasAttachment",
  "requiresOrderLookup",
  "requiresProductIdentification",
  "orderWriteEnabled",
] as const;

const SAFE_FLAG_SOURCE_VALUES = [
  "deterministic_rule",
  "model",
  "validator",
  "system",
] as const;

const SAFE_FLAG_LANGUAGE_VALUES = ["RO", "RU", "OTHER"] as const;

export type SafeFlagSource = (typeof SAFE_FLAG_SOURCE_VALUES)[number];
export type SafeFlagLanguage = (typeof SAFE_FLAG_LANGUAGE_VALUES)[number];
export type SafeFlags = Partial<
  Record<(typeof SAFE_FLAG_BOOLEAN_KEYS)[number], boolean>
> & {
  source?: SafeFlagSource;
  language?: SafeFlagLanguage;
};

export type ScheduleDraftWindowInput = {
  conversationId: string;
  latestInboundMessageId: string;
  latestInboundAt: Date;
  firstInboundAt: Date;
  dueAt: Date;
};

export type PersistSalesStageInput = {
  conversationId: string;
  salesStage: string;
  sourceInboundMessageId: string;
  occurredAt: Date;
};

export type RecordOperatorHandoffInput = {
  conversationId: string;
  sourceInboundMessageId?: string;
  sourceReplyId?: string;
  reasonCode: OperatorHandoffReasonCode;
  recommendedActionCode: RecommendedActionCode;
  safeFlags: SafeFlags;
};

const REASON_CODES: ReadonlySet<string> = new Set([
  "complaint",
  "human_request",
  "context_has_attachments",
  "change_order",
  "logistics",
  "collaboration",
  "unsupported_language",
  "medical",
  "order_confirmation_requires_operator",
  "validator_failed",
  "knowledge_evidence_invalid",
  "contradictory_source",
  "contradictory_offer",
  "unresolved_context",
  "unverified_origin",
  "ai_handoff",
  "unknown",
]);

const RECOMMENDED_ACTION_CODES: ReadonlySet<string> = new Set([
  "review_complaint",
  "take_conversation",
  "review_attachment_and_reply",
  "review_existing_order",
  "check_delivery_status",
  "route_to_owner",
  "reply_manually",
  "review_sensitive_question",
  "register_order_in_crm",
  "verify_product_facts_and_reply",
  "identify_product_and_offer",
  "inspect_conversation",
]);

const RECOMMENDED_ACTION_BY_REASON: Record<OperatorHandoffReasonCode, RecommendedActionCode> = {
  complaint: "review_complaint",
  human_request: "take_conversation",
  context_has_attachments: "review_attachment_and_reply",
  change_order: "review_existing_order",
  logistics: "check_delivery_status",
  collaboration: "route_to_owner",
  unsupported_language: "reply_manually",
  medical: "review_sensitive_question",
  order_confirmation_requires_operator: "register_order_in_crm",
  validator_failed: "verify_product_facts_and_reply",
  knowledge_evidence_invalid: "verify_product_facts_and_reply",
  contradictory_source: "identify_product_and_offer",
  contradictory_offer: "identify_product_and_offer",
  unresolved_context: "identify_product_and_offer",
  unverified_origin: "identify_product_and_offer",
  ai_handoff: "inspect_conversation",
  unknown: "inspect_conversation",
};

export function operatorHandoffMappingForReason(
  reason: string | null | undefined,
): {
  reasonCode: OperatorHandoffReasonCode;
  recommendedActionCode: RecommendedActionCode;
} {
  let reasonCode: OperatorHandoffReasonCode;
  if (reason === "unverified_commercial_context") {
    reasonCode = "unresolved_context";
  } else if (
    reason !== undefined &&
    reason !== null &&
    Object.prototype.hasOwnProperty.call(RECOMMENDED_ACTION_BY_REASON, reason)
  ) {
    reasonCode = reason as OperatorHandoffReasonCode;
  } else if (reason === undefined || reason === null || reason === "") {
    reasonCode = "ai_handoff";
  } else {
    reasonCode = "unknown";
  }

  return {
    reasonCode,
    recommendedActionCode: RECOMMENDED_ACTION_BY_REASON[reasonCode],
  };
}

const SAFE_FLAG_BOOLEAN_KEY_SET = new Set<string>(SAFE_FLAG_BOOLEAN_KEYS);
const SAFE_FLAG_SOURCE_VALUE_SET = new Set<string>(SAFE_FLAG_SOURCE_VALUES);
const SAFE_FLAG_LANGUAGE_VALUE_SET = new Set<string>(SAFE_FLAG_LANGUAGE_VALUES);

function validateSafeFlags(value: unknown): asserts value is SafeFlags {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    throw new Error("safeFlags must be a plain JSON object");
  }

  for (const [key, flagValue] of Object.entries(value)) {
    if (SAFE_FLAG_BOOLEAN_KEY_SET.has(key)) {
      if (typeof flagValue !== "boolean") {
        throw new Error(`safeFlags has an invalid boolean value for ${key}`);
      }
      continue;
    }

    if (key === "source") {
      if (
        typeof flagValue !== "string" ||
        !SAFE_FLAG_SOURCE_VALUE_SET.has(flagValue)
      ) {
        throw new Error("safeFlags has an invalid source value");
      }
      continue;
    }

    if (key === "language") {
      if (
        typeof flagValue !== "string" ||
        !SAFE_FLAG_LANGUAGE_VALUE_SET.has(flagValue)
      ) {
        throw new Error("safeFlags has an invalid language value");
      }
      continue;
    }

    throw new Error(`safeFlags contains an unknown key: ${key}`);
  }
}

function generationNumber(value: string): number {
  const generation = Number(value);
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new Error("Draft window generation is outside the safe integer range");
  }
  return generation;
}

export async function scheduleDraftWindow(
  client: PoolClient,
  input: ScheduleDraftWindowInput,
): Promise<{ generation: number; dueAt: Date }> {
  const result = await client.query<{ generation: string; due_at: Date }>(
    `INSERT INTO conversation_draft_windows
       (conversation_id, generation, status, first_inbound_at,
        latest_inbound_at, latest_inbound_message_id, due_at)
     VALUES ($1, 1, 'open', $2, $3, $4, $5)
     ON CONFLICT (conversation_id) DO UPDATE
     SET generation = conversation_draft_windows.generation + 1,
         status = 'open',
         first_inbound_at = CASE
           WHEN conversation_draft_windows.status = 'closed'
             THEN EXCLUDED.first_inbound_at
           ELSE conversation_draft_windows.first_inbound_at
         END,
         latest_inbound_at = EXCLUDED.latest_inbound_at,
         latest_inbound_message_id = EXCLUDED.latest_inbound_message_id,
         due_at = EXCLUDED.due_at,
         updated_at = now()
     RETURNING generation::text, due_at`,
    [
      input.conversationId,
      input.firstInboundAt,
      input.latestInboundAt,
      input.latestInboundMessageId,
      input.dueAt,
    ],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error("Draft window upsert returned no row");
  }

  return { generation: generationNumber(row.generation), dueAt: row.due_at };
}

export type ClaimDraftWindowOptions = {
  /**
   * C-2 recovery. A worker killed while generating leaves its window in
   * `generating`, and the reclaimed job would otherwise exit as "stale" and
   * leave the customer unanswered. When true, an exact-generation window that is
   * already `generating` is claimed again instead of being rejected.
   *
   * Pass true only for a retry (`job.attempts > 1`) of the job that owns this
   * generation. Ownership is provable: the job effect key
   * `generate-shadow-review:<conversationId>:<generation>` is unique, and this
   * function is the only writer of `generating`. A window `generating` for any
   * other generation still belongs to another job and stays "stale".
   */
  resumeAbandonedClaim?: boolean;
};

export async function claimDraftWindow(
  client: PoolClient,
  conversationId: string,
  generation: number,
  now: Date,
  options: ClaimDraftWindowOptions = {},
): Promise<"claimed" | "stale" | "not_due"> {
  const resumeAbandonedClaim = options.resumeAbandonedClaim === true;
  const claimed = await client.query(
    `UPDATE conversation_draft_windows
     SET status = 'generating', updated_at = now()
     WHERE conversation_id = $1
       AND generation = $2
       AND (status = 'open' OR ($4::boolean AND status = 'generating'))
       AND due_at <= $3
     RETURNING conversation_id`,
    [conversationId, generation, now, resumeAbandonedClaim],
  );
  if (claimed.rowCount === 1) {
    return "claimed";
  }

  const current = await client.query<{
    generation: string;
    status: "open" | "generating" | "closed";
    due_at: Date;
  }>(
    `SELECT generation::text, status, due_at
     FROM conversation_draft_windows
     WHERE conversation_id = $1`,
    [conversationId],
  );
  const row = current.rows[0];
  if (
    row === undefined ||
    generationNumber(row.generation) !== generation ||
    (row.status !== "open" &&
      !(resumeAbandonedClaim && row.status === "generating"))
  ) {
    return "stale";
  }
  return row.due_at > now ? "not_due" : "stale";
}

export async function completeDraftWindow(
  client: PoolClient,
  conversationId: string,
  generation: number,
): Promise<void> {
  await client.query(
    `UPDATE conversation_draft_windows
     SET status = 'closed', updated_at = now()
     WHERE conversation_id = $1
       AND generation = $2
       AND status = 'generating'`,
    [conversationId, generation],
  );
}

export async function reopenDraftWindowForRetry(
  client: PoolClient,
  conversationId: string,
  generation: number,
): Promise<boolean> {
  const conversation = await client.query<{ state: string }>(
    "SELECT state FROM conversations WHERE id = $1 FOR UPDATE",
    [conversationId],
  );
  if (conversation.rows[0]?.state !== "AI_ACTIVE") {
    return false;
  }

  const reopened = await client.query(
    `UPDATE conversation_draft_windows
     SET status = 'open', updated_at = now()
     WHERE conversation_id = $1
       AND generation = $2
       AND status = 'generating'
     RETURNING conversation_id`,
    [conversationId, generation],
  );
  return reopened.rowCount === 1;
}

export async function closeDraftWindow(
  client: PoolClient,
  conversationId: string,
  generation?: number,
): Promise<void> {
  // Conversation is always locked before its draft-window row in inbound and
  // takeover transactions, keeping their lock order consistent.
  await client.query("SELECT id FROM conversations WHERE id = $1 FOR UPDATE", [
    conversationId,
  ]);
  await client.query(
    `UPDATE conversation_draft_windows
     SET status = 'closed', updated_at = now()
     WHERE conversation_id = $1
       AND status IN ('open', 'generating')
       AND ($2::bigint IS NULL OR generation = $2)`,
    [conversationId, generation ?? null],
  );
}

export async function isCurrentGeneratingDraftWindow(
  client: PoolClient,
  conversationId: string,
  generation: number,
  options: { passiveOrderCapture?: boolean } = {},
): Promise<boolean> {
  const conversation = await client.query<{ state: string }>(
    "SELECT state FROM conversations WHERE id = $1 FOR UPDATE",
    [conversationId],
  );
  const state = conversation.rows[0]?.state;
  const passiveStateAllowed =
    options.passiveOrderCapture === true &&
    (state === "PRELUATA_MANUAL" || state === "NEEDS_OPERATOR");
  if (state !== "AI_ACTIVE" && !passiveStateAllowed) {
    await closeDraftWindow(client, conversationId, generation);
    return false;
  }

  const current = await client.query<{
    generation: string;
    status: "open" | "generating" | "closed";
  }>(
    `SELECT generation::text, status
     FROM conversation_draft_windows
     WHERE conversation_id = $1
     FOR UPDATE`,
    [conversationId],
  );
  const row = current.rows[0];
  const passiveClosedWindowAllowed =
    options.passiveOrderCapture === true &&
    passiveStateAllowed &&
    row?.status === "closed";
  if (
    row === undefined ||
    generationNumber(row.generation) !== generation ||
    (row.status !== "generating" && !passiveClosedWindowAllowed)
  ) {
    return false;
  }
  return true;
}

export async function persistSalesStage(
  client: PoolClient,
  input: PersistSalesStageInput,
): Promise<void> {
  await client.query(
    `INSERT INTO conversation_sales_stage_events
       (conversation_id, sales_stage, source_inbound_message_id, recorded_at)
     VALUES ($1, $2, $3, $4)`,
    [
      input.conversationId,
      input.salesStage,
      input.sourceInboundMessageId,
      input.occurredAt,
    ],
  );
  const updated = await client.query(
    `UPDATE conversations
     SET sales_stage = $2,
         sales_stage_source_message_id = $3,
         sales_stage_updated_at = $4
     WHERE id = $1`,
    [
      input.conversationId,
      input.salesStage,
      input.sourceInboundMessageId,
      input.occurredAt,
    ],
  );
  if (updated.rowCount !== 1) {
    throw new Error(`Conversation not found: ${input.conversationId}`);
  }
}

export async function recordOperatorHandoff(
  client: PoolClient,
  input: RecordOperatorHandoffInput,
): Promise<void> {
  if (!REASON_CODES.has(input.reasonCode)) {
    throw new Error(`Invalid controlled handoff reason code: ${input.reasonCode}`);
  }
  if (!RECOMMENDED_ACTION_CODES.has(input.recommendedActionCode)) {
    throw new Error(
      `Invalid controlled recommended action code: ${input.recommendedActionCode}`,
    );
  }
  validateSafeFlags(input.safeFlags);

  await client.query(
    `INSERT INTO operator_handoffs
       (conversation_id, source_inbound_message_id, source_reply_id,
        reason_code, recommended_action_code, safe_flags)
     SELECT $1, $2, $3, $4, $5, $6::jsonb
     WHERE $2::uuid IS NULL OR NOT EXISTS (
       SELECT 1 FROM operator_handoffs
       WHERE conversation_id = $1 AND source_inbound_message_id = $2
     )`,
    [
      input.conversationId,
      input.sourceInboundMessageId ?? null,
      input.sourceReplyId ?? null,
      input.reasonCode,
      input.recommendedActionCode,
      JSON.stringify(input.safeFlags),
    ],
  );
}
