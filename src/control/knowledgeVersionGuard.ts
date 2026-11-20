import type { Pool, PoolClient } from "pg";

import { scheduleDraftWindow } from "../db/conversationWorkflowRepository.js";

export function assertKnowledgeVersion(version: string): void {
  if (!/^[0-9a-f]{64}$/.test(version)) {
    throw new Error("Invalid knowledge version: expected lowercase SHA-256 hex");
  }
}

export async function publishRuntimeKnowledgeVersion(
  pool: Pool,
  version: string,
): Promise<void> {
  assertKnowledgeVersion(version);
  await pool.query(
    `INSERT INTO runtime_knowledge_state
       (singleton_key, knowledge_version, updated_at)
     VALUES (1, $1, now())
     ON CONFLICT (singleton_key) DO UPDATE
     SET knowledge_version = EXCLUDED.knowledge_version,
         updated_at = now()`,
    [version],
  );
}

export async function readRuntimeKnowledgeVersion(
  client: PoolClient,
): Promise<string> {
  const result = await client.query<{ knowledge_version: string }>(
    `SELECT knowledge_version FROM runtime_knowledge_state
     WHERE singleton_key = 1 FOR SHARE`,
  );
  return result.rows[0]?.knowledge_version ?? "";
}

export type StaleReplyGuardResult =
  | "fresh"
  | "suppressed"
  | "already_suppressed"
  | "not_found"
  | "unverifiable"
  | "not_actionable";

export type ReplacementAttemptResult = {
  inserted: boolean;
  generation?: number;
};

export async function scheduleKnowledgeReplacementAttempt(
  client: PoolClient,
  input: {
    conversationId: string;
    inboundMessageId: string;
    knowledgeVersion: string;
    now: Date;
  },
): Promise<ReplacementAttemptResult> {
  assertKnowledgeVersion(input.knowledgeVersion);
  const conversation = await client.query<{ state: string }>(
    "SELECT state FROM conversations WHERE id=$1 FOR UPDATE",
    [input.conversationId],
  );
  if (conversation.rows[0]?.state !== "AI_ACTIVE") return { inserted: false };

  const latest = await client.query<{ id: string; occurred_at: Date }>(
    `SELECT id, occurred_at FROM messages
     WHERE conversation_id=$1 AND direction='inbound'
     ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT 1`,
    [input.conversationId],
  );
  const inbound = latest.rows[0];
  if (inbound === undefined || inbound.id !== input.inboundMessageId) {
    return { inserted: false };
  }

  const currentWindow = await client.query<{
    generation: string;
    status: "open" | "generating" | "closed";
    first_inbound_at: Date;
  }>(
    `SELECT generation::text, status, first_inbound_at
     FROM conversation_draft_windows WHERE conversation_id=$1 FOR UPDATE`,
    [input.conversationId],
  );
  const currentGeneration = currentWindow.rows[0] === undefined
    ? 0
    : Number(currentWindow.rows[0].generation);
  if (!Number.isSafeInteger(currentGeneration) || currentGeneration < 0) {
    throw new Error("Draft window generation is outside the safe integer range");
  }
  const nextGeneration = currentGeneration + 1;
  if (!Number.isSafeInteger(nextGeneration)) {
    throw new Error("Draft window generation is outside the safe integer range");
  }

  const existing = await client.query<{ generation: string; status: string }>(
    `SELECT generation::text, status FROM knowledge_replacement_attempts
     WHERE conversation_id=$1 AND inbound_message_id=$2 AND knowledge_version=$3
     FOR UPDATE`,
    [input.conversationId, input.inboundMessageId, input.knowledgeVersion],
  );
  const existingAttempt = existing.rows[0];
  if (existingAttempt !== undefined && existingAttempt.status !== "obsolete") {
    return {
      inserted: false,
      generation: Number(existingAttempt.generation),
    };
  }
  if (existingAttempt === undefined) {
    await client.query(
      `INSERT INTO knowledge_replacement_attempts
         (conversation_id, inbound_message_id, knowledge_version, generation, status)
       VALUES ($1, $2, $3, $4, 'scheduled')`,
      [input.conversationId, input.inboundMessageId, input.knowledgeVersion, nextGeneration],
    );
  } else {
    const reactivated = await client.query(
      `UPDATE knowledge_replacement_attempts
       SET generation=$4, status='scheduled', completed_at=NULL, obsolete_at=NULL,
           updated_at=$5
       WHERE conversation_id=$1 AND inbound_message_id=$2 AND knowledge_version=$3
         AND status='obsolete'`,
      [
        input.conversationId,
        input.inboundMessageId,
        input.knowledgeVersion,
        nextGeneration,
        input.now,
      ],
    );
    if (reactivated.rowCount !== 1) {
      throw new Error("Obsolete knowledge replacement attempt could not be reactivated");
    }
  }

  const scheduled = await scheduleDraftWindow(client, {
    conversationId: input.conversationId,
    latestInboundMessageId: input.inboundMessageId,
    latestInboundAt: inbound.occurred_at,
    firstInboundAt:
      currentWindow.rows[0] === undefined || currentWindow.rows[0].status === "closed"
        ? inbound.occurred_at
        : currentWindow.rows[0].first_inbound_at,
    dueAt: input.now,
  });
  if (scheduled.generation !== nextGeneration) {
    throw new Error("Replacement attempt generation does not match the current draft window");
  }

  await client.query(
    `UPDATE knowledge_replacement_attempts
     SET status='obsolete', obsolete_at=$4, updated_at=$4
     WHERE conversation_id=$1 AND inbound_message_id=$2
       AND knowledge_version<>$3 AND status='scheduled'`,
    [input.conversationId, input.inboundMessageId, input.knowledgeVersion, input.now],
  );
  await client.query(
    `INSERT INTO jobs (job_type, state, payload, effect_key, next_attempt_at)
     VALUES ('GENERATE_SHADOW_REVIEW', 'queued', $1::jsonb, $2, $3)
     ON CONFLICT (effect_key) DO NOTHING`,
    [
      JSON.stringify({
        conversationId: input.conversationId,
        generation: scheduled.generation,
        replacementKnowledgeVersion: input.knowledgeVersion,
      }),
      `generate-shadow-review:${input.conversationId}:${scheduled.generation}`,
      input.now,
    ],
  );
  return { inserted: true, generation: scheduled.generation };
}

export async function suppressStaleReplyAndScheduleReplacement(
  client: PoolClient,
  input: {
    replyId: string;
    currentVersion: string;
    now: Date;
    includeSending?: boolean;
  },
): Promise<StaleReplyGuardResult> {
  const candidate = await client.query<{ conversation_id: string }>(
    "SELECT conversation_id FROM outbound_replies WHERE id = $1",
    [input.replyId],
  );
  const candidateRow = candidate.rows[0];
  if (candidateRow === undefined) return "not_found";

  const state = await client.query<{ knowledge_version: string }>(
    `SELECT knowledge_version FROM runtime_knowledge_state
     WHERE singleton_key = 1 FOR SHARE`,
  );
  const persistedVersion = state.rows[0]?.knowledge_version;
  if (persistedVersion === undefined) return "unverifiable";
  // The database row is authoritative; currentVersion is only a caller's same-transaction hint.
  const currentVersion = input.currentVersion === persistedVersion
    ? input.currentVersion
    : persistedVersion;

  const conversation = await client.query<{ state: string }>(
    "SELECT state FROM conversations WHERE id = $1 FOR UPDATE",
    [candidateRow.conversation_id],
  );
  if (conversation.rows[0] === undefined) return "not_found";

  const lockedReply = await client.query<{
    conversation_id: string;
    knowledge_version: string;
    status: string;
  }>(
    `SELECT conversation_id, knowledge_version, status
     FROM outbound_replies WHERE id = $1 FOR UPDATE`,
    [input.replyId],
  );
  const reply = lockedReply.rows[0];
  if (reply === undefined) return "not_found";
  if (reply.knowledge_version === currentVersion) return "fresh";
  if (reply.status === "suppressed") return "already_suppressed";
  const actionableStatuses = input.includeSending === true
    ? ["pending", "approved", "retry", "sending"]
    : ["pending", "approved", "retry"];
  if (!actionableStatuses.includes(reply.status)) {
    return "not_actionable";
  }

  const suppressed = await client.query(
    `UPDATE outbound_replies
     SET status = 'suppressed', last_error_code = 'knowledge_changed', updated_at = $2
     WHERE id = $1 AND status = ANY($3::text[])`,
    [input.replyId, input.now, actionableStatuses],
  );
  if (suppressed.rowCount !== 1) return "not_actionable";

  await client.query(
    `INSERT INTO audit_log (actor_type, action, entity_type, entity_id, details)
     VALUES ('system', 'reply_knowledge_changed', 'outbound_reply', $1, $2::jsonb)`,
    [
      input.replyId,
      JSON.stringify({
        replyId: input.replyId,
        oldVersion: reply.knowledge_version,
        newVersion: currentVersion,
      }),
    ],
  );

  if (conversation.rows[0].state !== "AI_ACTIVE") return "suppressed";

  const latestInbound = await client.query<{ id: string }>(
    `SELECT id FROM messages WHERE conversation_id=$1 AND direction='inbound'
     ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT 1`,
    [reply.conversation_id],
  );
  const inbound = latestInbound.rows[0];
  if (inbound === undefined) return "suppressed";
  await scheduleKnowledgeReplacementAttempt(client, {
    conversationId: reply.conversation_id,
    inboundMessageId: inbound.id,
    knowledgeVersion: currentVersion,
    now: input.now,
  });
  return "suppressed";
}
