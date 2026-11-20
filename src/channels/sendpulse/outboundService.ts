import type { Pool } from "pg";

import {
  readRuntimeKnowledgeVersion,
  suppressStaleReplyAndScheduleReplacement,
} from "../../control/knowledgeVersionGuard.js";

import {
  operatorHandoffMappingForReason,
  recordOperatorHandoff,
} from "../../db/conversationWorkflowRepository.js";

import { classifyMetaAttachmentPayload } from "../meta/attachmentContext.js";
import type { SendPulseClient } from "./client.js";
import type { PreSendBlockReason, ReplyContextAnchor } from "./preSendGuard.js";

export type PreparedReply = {
  id: string;
  recipientId: string;
  text: string;
  effectKey: string;
  status: "pending" | "approved" | "retry";
  channel: string;
  provider: string;
  contextAnchor?: ReplyContextAnchor;
  contextSourceIds?: readonly string[];
  followUp?: boolean;
  contextAttachmentsImageOnly?: boolean;
};

export type ClaimReplyResult =
  | { status: "claimed"; reply: PreparedReply }
  | { status: "blocked" | "already_sent" };

export type OutboundReplyStore = {
  claimReply(replyId: string, requireApproval: boolean): Promise<ClaimReplyResult>;
  markSent(replyId: string, providerMessageId: string): Promise<void>;
  markRetry(replyId: string, errorCode: string): Promise<void>;
  // escalate=false oprește doar răspunsul; conversația rămâne la vânzător.
  blockForOperator(replyId: string, reason: PreSendBlockReason, escalate?: boolean): Promise<void>;
  confirmClaim(replyId: string): Promise<
    boolean | "context_changed" | "knowledge_changed" | "knowledge_unavailable"
  >;
};

export type OutboundService = {
  sendPreparedReply(
    replyId: string,
  ): Promise<"sent" | "suppressed" | "retry">;
};

// Revenirile poartă în cheie mesajul clientului de care țin: `follow-up:<id mesaj>:<nr>`.
export const FOLLOW_UP_EFFECT_PREFIX = "follow-up:";
const FOLLOW_UP_TARGET_SQL = `CASE WHEN reply.effect_key LIKE 'follow-up:%'
               THEN split_part(reply.effect_key, ':', 2)::uuid END`;

type ReplyRow = {
  id: string;
  recipient_id: string;
  body: string;
  effect_key: string;
  status: string;
  channel: string;
  approved_at: Date | null;
  conversation_state: string;
  manual_pause_until: Date | null;
  context_provider: string | null;
  context_provider_message_id: string | null;
  context_body: string | null;
  context_occurred_at: Date | null;
  context_source_ids: string[] | null;
  context_conversation_id: string | null;
};

// Atașamentele clientului de la ancoră și din secundele dinaintea ei (aceeași rafală)
// sunt numai imagini, deci modelul le-a văzut. Fără niciun atașament → false (nimic de relaxat).
async function anchorAttachmentsAreImagesOnly(
  client: { query: Pool["query"] },
  conversationId: string,
  anchorOccurredAt: Date,
): Promise<boolean> {
  const rows = await client.query<{ raw_payload: unknown }>(
    `SELECT raw_payload FROM messages
     WHERE conversation_id = $1 AND direction = 'inbound'
       AND occurred_at BETWEEN $2::timestamptz - interval '5 seconds' AND $2::timestamptz`,
    [conversationId, anchorOccurredAt],
  );
  const kinds = rows.rows.map((row) => classifyMetaAttachmentPayload(row.raw_payload).kind);
  const withAttachments = kinds.filter((kind) => kind !== "none");
  return withAttachments.length > 0 && withAttachments.every((kind) => kind === "image");
}

export function createPostgresOutboundReplyStore(pool: Pool): OutboundReplyStore {
  return {
    async claimReply(replyId, requireApproval) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const beforeGuard = await client.query<{ status: string }>(
          "SELECT status FROM outbound_replies WHERE id = $1",
          [replyId],
        );
        if (beforeGuard.rows[0]?.status === "sent") {
          await client.query("COMMIT");
          return { status: "already_sent" };
        }
        const currentVersion = await readRuntimeKnowledgeVersion(client);
        const knowledgeGuard = await suppressStaleReplyAndScheduleReplacement(client, {
          replyId,
          currentVersion,
          now: new Date(),
        });
        if (knowledgeGuard !== "fresh") {
          await client.query("COMMIT");
          return { status: "blocked" };
        }
        const result = await client.query<ReplyRow>(
          `SELECT reply.id,
                  reply.recipient_id,
                  COALESCE(reply.approved_body, reply.body) AS body,
                  reply.effect_key,
                  reply.status,
                  reply.channel,
                  reply.approved_at,
                  conversation.state AS conversation_state,
                  conversation.manual_pause_until,
                  target.provider AS context_provider,
                  target.provider_message_id AS context_provider_message_id,
                  target.body AS context_body,
                  target.occurred_at AS context_occurred_at,
                  review.source_ids AS context_source_ids,
                  target.conversation_id AS context_conversation_id
           FROM outbound_replies AS reply
           JOIN conversations AS conversation ON conversation.id = reply.conversation_id
           LEFT JOIN shadow_reviews AS review
             ON reply.effect_key = 'shadow-review-reply:' || review.id::text
           LEFT JOIN messages AS target ON target.id = COALESCE(
             review.inbound_message_id,
             ${FOLLOW_UP_TARGET_SQL}
           )
           WHERE reply.id = $1
           FOR UPDATE OF reply, conversation`,
          [replyId],
        );
        const row = result.rows[0];
        if (row === undefined) {
          await client.query("COMMIT");
          return { status: "blocked" };
        }
        if (row.status === "sent") {
          await client.query("COMMIT");
          return { status: "already_sent" };
        }

        const manuallyControlled =
          row.conversation_state !== "AI_ACTIVE" ||
          (row.manual_pause_until !== null && row.manual_pause_until > new Date());
        const allowedStatus =
          row.status === "pending" ||
          row.status === "approved" ||
          row.status === "retry";
        const approved = !requireApproval || row.approved_at !== null;

        if (manuallyControlled) {
          await client.query(
            `UPDATE outbound_replies
             SET status = 'suppressed', updated_at = now()
             WHERE id = $1 AND status IN ('pending', 'approved', 'retry')`,
            [replyId],
          );
          await client.query("COMMIT");
          return { status: "blocked" };
        }
        if (!allowedStatus || !approved) {
          await client.query("COMMIT");
          return { status: "blocked" };
        }

        const imagesOnly =
          row.context_conversation_id !== null && row.context_occurred_at !== null
            ? await anchorAttachmentsAreImagesOnly(
                client,
                row.context_conversation_id,
                row.context_occurred_at,
              )
            : false;
        await client.query(
          `UPDATE outbound_replies
           SET status = 'sending', updated_at = now()
           WHERE id = $1`,
          [replyId],
        );
        await client.query("COMMIT");
        return {
          status: "claimed",
          reply: {
            id: row.id,
            recipientId: row.recipient_id,
            text: row.body,
            effectKey: row.effect_key,
            status: row.status as PreparedReply["status"],
            channel: row.channel,
            ...(row.effect_key.startsWith(FOLLOW_UP_EFFECT_PREFIX) ? { followUp: true } : {}),
            ...(imagesOnly ? { contextAttachmentsImageOnly: true } : {}),
            provider: row.context_provider ?? "",
            contextSourceIds: Array.isArray(row.context_source_ids)
              ? row.context_source_ids.filter((sourceId) => typeof sourceId === "string")
              : [],
            ...(row.context_body !== null && row.context_occurred_at !== null
              ? {
                  contextAnchor: {
                    text: row.context_body,
                    occurredAt: row.context_occurred_at,
                    ...(row.context_provider_message_id === null
                      ? {}
                      : { providerMessageId: row.context_provider_message_id }),
                  },
                }
              : {}),
          },
        };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async confirmClaim(replyId) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const currentVersion = await readRuntimeKnowledgeVersion(client);
        const knowledgeGuard = await suppressStaleReplyAndScheduleReplacement(client, {
          replyId,
          currentVersion,
          now: new Date(),
          includeSending: true,
        });
        if (knowledgeGuard === "unverifiable") {
          await client.query(
            `UPDATE outbound_replies
             SET status='retry', last_error_code='knowledge_unavailable', updated_at=now()
             WHERE id=$1 AND status='sending'`,
            [replyId],
          );
          await client.query("COMMIT");
          return "knowledge_unavailable";
        }
        if (knowledgeGuard === "suppressed" || knowledgeGuard === "already_suppressed") {
          await client.query("COMMIT");
          return "knowledge_changed";
        }
        if (knowledgeGuard !== "fresh") {
          await client.query("COMMIT");
          return false;
        }

        const result = await client.query<{
          id: string;
          ai_active: boolean;
          not_manually_paused: boolean;
          ai_responds: boolean;
          has_newer_message: boolean;
        }>(
          `SELECT reply.id,
                  conversation.state = 'AI_ACTIVE' AS ai_active,
                  (conversation.manual_pause_until IS NULL OR conversation.manual_pause_until <= now())
                    AS not_manually_paused,
                  EXISTS (SELECT 1 FROM runtime_switches WHERE key = 'AI_RASPUNDE' AND enabled)
                    AS ai_responds,
                  EXISTS (
                    SELECT 1 FROM messages AS newer
                    WHERE newer.conversation_id = reply.conversation_id
                      AND (newer.occurred_at, newer.created_at, newer.id) >
                          (target.occurred_at, target.created_at, target.id)
                  ) OR EXISTS (
                    SELECT 1
                    FROM provider_links AS reply_identity
                    JOIN inbound_events AS pending
                      ON pending.provider = reply_identity.provider
                     AND pending.raw_payload->>'channel' = reply_identity.channel
                     AND pending.raw_payload->>'providerContactId' = reply_identity.external_id
                    WHERE reply_identity.conversation_id = reply.conversation_id
                      AND reply_identity.provider = target.provider
                      AND reply_identity.channel = target.channel
                      AND pending.event_type = 'message.inbound'
                      AND pending.processed_at IS NULL
                      AND pending.occurred_at > target.occurred_at
                  ) AS has_newer_message
           FROM outbound_replies AS reply
           JOIN conversations AS conversation ON conversation.id = reply.conversation_id
           LEFT JOIN shadow_reviews AS review
             ON reply.effect_key = 'shadow-review-reply:' || review.id::text
           JOIN messages AS target ON target.id = COALESCE(
             review.inbound_message_id,
             ${FOLLOW_UP_TARGET_SQL}
           )
           WHERE reply.id = $1 AND reply.status = 'sending'`,
          [replyId],
        );
        await client.query("COMMIT");
        const check = result.rows[0];
        if (
          check === undefined ||
          !check.ai_active ||
          !check.not_manually_paused ||
          !check.ai_responds
        ) {
          return false;
        }
        return check.has_newer_message ? "context_changed" : true;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async blockForOperator(replyId, reason, escalate = true) {
      if (!escalate) {
        await pool.query(
          `UPDATE outbound_replies
           SET status = 'suppressed', last_error_code = $2, updated_at = now()
           WHERE id = $1 AND status = 'sending'`,
          [replyId, reason],
        );
        await pool.query(
          `INSERT INTO audit_log (actor_type, action, entity_type, entity_id, details)
           VALUES ('system', 'reply_context_blocked', 'outbound_reply', $1, $2::jsonb)`,
          [replyId, JSON.stringify({ reason, escalate: false })],
        );
        return;
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Match manual takeover's lock order: conversation before reply.
        await client.query(
          `SELECT conversation.id
           FROM conversations AS conversation
           JOIN outbound_replies AS reply ON reply.conversation_id = conversation.id
           WHERE reply.id = $1 FOR UPDATE OF conversation`,
          [replyId],
        );
        const changed = await client.query<{ conversation_id: string }>(
          `UPDATE outbound_replies
           SET status = 'suppressed', last_error_code = $2, updated_at = now()
           WHERE id = $1 AND status = 'sending'
           RETURNING conversation_id`,
          [replyId, reason],
        );
        const conversationId = changed.rows[0]?.conversation_id;
        if (conversationId !== undefined) {
          const escalated = await client.query(
            `UPDATE conversations
             SET state = 'NEEDS_OPERATOR',
                 escalation_reason_code = $2,
                 escalation_requested_at = now(),
                 human_takeover_at = NULL,
                 manual_pause_until = NULL,
                 updated_at = now()
             WHERE id = $1 AND state = 'AI_ACTIVE'`,
            [conversationId, reason],
          );
          // Cardul „Necesită operator” citește numai operator_handoffs; fără acest rând
          // conversația blocată rămânea invizibilă (audit G-3, 10.11.2026).
          const handoff = operatorHandoffMappingForReason(
            reason === "context_has_attachments"
              ? "context_has_attachments"
              : reason === "context_commercial_unverified"
                ? "unverified_commercial_context"
                : null,
          );
          if ((escalated.rowCount ?? 0) > 0) await recordOperatorHandoff(client, {
            conversationId,
            sourceReplyId: replyId,
            reasonCode: handoff.reasonCode,
            recommendedActionCode: handoff.recommendedActionCode,
            safeFlags: {
              source: "validator",
              ...(reason === "context_has_attachments" ? { hasAttachment: true } : {}),
            },
          });
          await client.query(
            `INSERT INTO audit_log (actor_type, action, entity_type, entity_id, details)
             VALUES ('system', 'reply_context_blocked', 'outbound_reply', $1, $2::jsonb)`,
            [replyId, JSON.stringify({ reason })],
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },

    async markSent(replyId, providerMessageId) {
      const result = await pool.query(
        `UPDATE outbound_replies
         SET status = 'sent',
             provider_message_id = $2,
             sent_at = now(),
             updated_at = now()
         WHERE id = $1 AND status = 'sending'`,
        [replyId, providerMessageId],
      );
      if (result.rowCount !== 1) {
        throw new Error(`Sending reply not found: ${replyId}`);
      }
    },

    async markRetry(replyId, errorCode) {
      const result = await pool.query(
        `UPDATE outbound_replies
         SET status = 'retry', last_error_code = $2, updated_at = now()
         WHERE id = $1 AND status = 'sending'`,
        [replyId, errorCode],
      );
      if (result.rowCount !== 1) {
        throw new Error(`Sending reply not found for retry: ${replyId}`);
      }
    },
  };
}

type ContextGuard = (reply: PreparedReply) => Promise<
  { allowed: true } | { allowed: false; reason: PreSendBlockReason }
>;

export function createOutboundService(options: {
  aiResponds: boolean;
  sendMode: "off" | "shadow" | "approval" | "live";
  store: OutboundReplyStore;
  client?: SendPulseClient;
  contextGuard?: ContextGuard;
  metaClient?: SendPulseClient;
  metaContextGuard?: ContextGuard;
  instagramClient?: SendPulseClient;
  instagramContextGuard?: ContextGuard;
}): OutboundService {
  return {
    async sendPreparedReply(replyId) {
      if (
        !options.aiResponds ||
        options.sendMode === "off" ||
        options.sendMode === "shadow"
      ) {
        return "suppressed";
      }

      const claim = await options.store.claimReply(
        replyId,
        options.sendMode === "approval",
      );
      if (claim.status === "already_sent") {
        return "sent";
      }
      if (claim.status !== "claimed") {
        return "suppressed";
      }

      // Selectarea rutei este exactă; un canal necunoscut nu poate folosi alt client.
      const route = claim.reply.provider === "sendpulse" && claim.reply.channel === "legacy"
        ? { client: options.client, contextGuard: options.contextGuard }
        : claim.reply.provider === "meta" && claim.reply.channel === "messenger"
          ? { client: options.metaClient, contextGuard: options.metaContextGuard }
          : claim.reply.provider === "meta" && claim.reply.channel === "instagram"
            ? { client: options.instagramClient, contextGuard: options.instagramContextGuard }
            : undefined;
      const client = route?.client;
      const contextGuard = route?.contextGuard;

      let contextCheck: { allowed: true } | { allowed: false; reason: PreSendBlockReason };
      try {
        contextCheck = contextGuard === undefined || client === undefined
          ? { allowed: false, reason: "context_history_unavailable" }
          : await contextGuard(claim.reply);
      } catch {
        contextCheck = { allowed: false, reason: "context_history_unavailable" };
      }
      if (!contextCheck.allowed) {
        // O revenire depășită sau un răspuns la care pagina a răspuns deja nu cer operator.
        if (
          claim.reply.followUp === true ||
          contextCheck.reason === "context_answered_by_page" ||
          contextCheck.reason === "context_changed"
        ) {
          await options.store.blockForOperator(replyId, contextCheck.reason, false);
        } else {
          await options.store.blockForOperator(replyId, contextCheck.reason);
        }
        return "suppressed";
      }
      // History I/O can overlap an inbound, manual takeover or emergency stop.
      const confirmation = await options.store.confirmClaim(replyId);
      if (confirmation === "knowledge_changed") {
        return "suppressed";
      }
      if (confirmation === "knowledge_unavailable") {
        return "retry";
      }
      if (confirmation === "context_changed") {
        await options.store.blockForOperator(replyId, "context_changed", false);
        return "suppressed";
      }
      if (!confirmation) {
        if (claim.reply.followUp === true) {
          await options.store.blockForOperator(replyId, "context_changed", false);
        } else {
          await options.store.blockForOperator(replyId, "context_changed");
        }
        return "suppressed";
      }

      try {
        const receipt = await client!.sendText({
          recipientId: claim.reply.recipientId,
          text: claim.reply.text,
          effectKey: claim.reply.effectKey,
        });
        await options.store.markSent(replyId, receipt.providerMessageId);
        return "sent";
      } catch (error) {
        const code = error instanceof Error ? error.name : "UNKNOWN_ERROR";
        await options.store.markRetry(replyId, code);
        return "retry";
      }
    },
  };
}
