import { createHash } from "node:crypto";

import type { Pool } from "pg";

import {
  readRuntimeKnowledgeVersion,
  suppressStaleReplyAndScheduleReplacement,
} from "./knowledgeVersionGuard.js";

export type ConversationControl = {
  takeover(id: string, actor: string): Promise<void>;
  resume(id: string, actor: string): Promise<void>;
  approveReply(
    replyId: string,
    editedText: string,
    actor: string,
  ): Promise<"queued" | "suppressed" | "ai_off" | "knowledge_changed" | "knowledge_unavailable">;
};

export function createConversationControl(pool: Pool): ConversationControl {
  return {
    async takeover(id, actor) {
      const takeoverAt = new Date();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const previous = await client.query<{
          state: string;
          escalation_reason_code: string | null;
          escalation_requested_at: Date | null;
          human_takeover_at: Date | null;
        }>(
          `SELECT state, escalation_reason_code, escalation_requested_at, human_takeover_at
           FROM conversations WHERE id = $1 FOR UPDATE`,
          [id],
        );
        const existingEscalation = previous.rows[0];
        const hasCurrentEscalation =
          existingEscalation?.state === "NEEDS_OPERATOR" ||
          existingEscalation?.state === "PRELUATA_MANUAL";
        const escalationReasonCode = hasCurrentEscalation
          ? existingEscalation?.escalation_reason_code ?? "manual_takeover"
          : "manual_takeover";
        const escalationRequestedAt = hasCurrentEscalation
          ? existingEscalation?.escalation_requested_at ?? takeoverAt
          : takeoverAt;
        const humanTakeoverAt = existingEscalation?.state === "PRELUATA_MANUAL"
          ? existingEscalation.human_takeover_at ?? takeoverAt
          : takeoverAt;
        const changed = await client.query(
          `UPDATE conversations
           SET state = 'PRELUATA_MANUAL',
               manual_pause_until = NULL,
               escalation_reason_code = $2,
               escalation_requested_at = $3,
               human_takeover_at = $4,
               updated_at = now()
           WHERE id = $1`,
          [id, escalationReasonCode, escalationRequestedAt, humanTakeoverAt],
        );
        if (changed.rowCount !== 1) throw new Error(`Conversation not found: ${id}`);
        await client.query(
          `UPDATE outbound_replies
           SET status = 'suppressed', updated_at = now()
           WHERE conversation_id = $1
             AND status IN ('pending', 'approved', 'retry')`,
          [id],
        );
        await client.query(
          `INSERT INTO audit_log
             (actor_type, actor_id, action, entity_type, entity_id)
           VALUES ('human', $2, 'manual_takeover', 'conversation', $1)`,
          [id, actor],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async resume(id, actor) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const changed = await client.query(
          `UPDATE conversations
           SET state = 'AI_ACTIVE', manual_pause_until = NULL, updated_at = now()
           WHERE id = $1`,
          [id],
        );
        if (changed.rowCount !== 1) throw new Error(`Conversation not found: ${id}`);
        await client.query(
          `INSERT INTO audit_log
             (actor_type, actor_id, action, entity_type, entity_id)
           VALUES ('human', $2, 'ai_resumed', 'conversation', $1)`,
          [id, actor],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async approveReply(replyId, editedText, actor) {
      const text = editedText.trim();
      if (text.length === 0) throw new Error("Approved reply cannot be empty");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const currentVersion = await readRuntimeKnowledgeVersion(client);
        const knowledgeGuard = await suppressStaleReplyAndScheduleReplacement(client, {
          replyId,
          currentVersion,
          now: new Date(),
        });
        if (knowledgeGuard === "not_found") {
          throw new Error(`Reply not found: ${replyId}`);
        }
        if (knowledgeGuard === "unverifiable") {
          await client.query("COMMIT");
          return "knowledge_unavailable";
        }
        if (knowledgeGuard === "suppressed") {
          await client.query("COMMIT");
          return "knowledge_changed";
        }
        if (knowledgeGuard === "already_suppressed" || knowledgeGuard === "not_actionable") {
          await client.query("COMMIT");
          return "suppressed";
        }
        const found = await client.query<{
          body: string;
          status: string;
          conversation_state: string;
        }>(
          `SELECT reply.body, reply.status, conversation.state AS conversation_state
           FROM outbound_replies AS reply
           JOIN conversations AS conversation ON conversation.id = reply.conversation_id
           WHERE reply.id = $1
           FOR UPDATE OF reply, conversation`,
          [replyId],
        );
        const row = found.rows[0];
        if (row === undefined) throw new Error(`Reply not found: ${replyId}`);
        const suppressed =
          row.status === "suppressed" || row.conversation_state !== "AI_ACTIVE";
        // Cu AI_RASPUNDE oprit trimiterea n-ar pleca, iar aprobarea s-ar consuma fără efect.
        const aiSwitch = await client.query<{ enabled: boolean }>(
          "SELECT enabled FROM runtime_switches WHERE key = 'AI_RASPUNDE'",
        );
        if (!suppressed && aiSwitch.rows[0]?.enabled !== true) {
          await client.query("ROLLBACK");
          return "ai_off";
        }
        const hash = createHash("sha256").update(row.body, "utf8").digest("hex");
        await client.query(
          `INSERT INTO reply_approvals
             (reply_id, actor_id, original_body_hash, edited_body)
           VALUES ($1, $2, $3, $4)`,
          [replyId, actor, hash, text],
        );
        if (!suppressed) {
          await client.query(
            `UPDATE outbound_replies
             SET approved_body = $2, status = 'approved', approved_at = now(), updated_at = now()
             WHERE id = $1`,
            [replyId, text],
          );
          await client.query(
            `INSERT INTO jobs (job_type, payload, effect_key, next_attempt_at)
             VALUES ('SEND_REPLY', $1::jsonb, $2, now())
             ON CONFLICT (effect_key) DO NOTHING`,
            [JSON.stringify({ replyId }), `send-reply:${replyId}`],
          );
        }
        await client.query(
          `INSERT INTO audit_log
             (actor_type, actor_id, action, entity_type, entity_id, details)
           VALUES ('human', $2, 'reply_approved', 'outbound_reply', $1, $3::jsonb)`,
          [replyId, actor, JSON.stringify({ originalBodyHash: hash, suppressed })],
        );
        await client.query("COMMIT");
        return suppressed ? "suppressed" : "queued";
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
