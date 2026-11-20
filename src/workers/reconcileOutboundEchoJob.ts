import type { Pool } from "pg";

import type { SendPulseConversationReader } from "../channels/sendpulse/historyClient.js";
import { createSalesStateStore } from "../conversation/salesState.js";
import type { JobRecord } from "../queue/types.js";

const JOB_TYPE = "RECONCILE_OUTBOUND_ECHO";

type ReconcileMessage = {
  id: string;
  conversation_id: string;
  provider_message_id: string;
  provider_contact_id: string | null;
  own_outbound_reply_id: string | null;
};

type LockedMessage = ReconcileMessage & {
  occurred_at: Date;
  created_at: Date;
};

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function validMessageId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}

export function createReconcileOutboundEchoJobHandler(
  pool: Pool,
  reader: SendPulseConversationReader,
): (job: JobRecord) => Promise<string> {
  const salesStateStore = createSalesStateStore(pool);

  return async (job) => {
    const payload = record(job.payload);
    const messageId = payload?.messageId;
    if (job.jobType !== JOB_TYPE || !validMessageId(messageId)) {
      throw new Error("invalid_reconcile_outbound_echo_job");
    }

    const messageResult = await pool.query<ReconcileMessage>(
      `SELECT id, conversation_id, provider_message_id,
              raw_payload->>'providerContactId' AS provider_contact_id,
              raw_payload->>'ownOutboundReplyId' AS own_outbound_reply_id
       FROM messages
       WHERE id = $1 AND direction = 'outbound' AND provider = 'sendpulse'`,
      [messageId],
    );
    const message = messageResult.rows[0];
    if (message === undefined) {
      return `outbound-echo:manual:${messageId}`;
    }
    if (
      typeof message.own_outbound_reply_id === "string" &&
      message.own_outbound_reply_id.length > 0
    ) {
      return `outbound-echo:own:${messageId}`;
    }
    if (
      typeof message.provider_contact_id !== "string" ||
      message.provider_contact_id.trim().length === 0 ||
      typeof message.provider_message_id !== "string" ||
      message.provider_message_id.length === 0
    ) {
      return `outbound-echo:manual:${messageId}`;
    }

    const history = await reader.getConversationHistory(
      message.provider_contact_id,
    );
    if (history === undefined) {
      throw new Error("outbound_history_unavailable");
    }

    const historyMatches = history.messages.filter(
      (candidate) =>
        candidate.direction === "outbound" &&
        (candidate.providerMessageId === message.provider_message_id ||
          candidate.id === message.provider_message_id),
    );
    if (historyMatches.length !== 1) {
      return `outbound-echo:manual:${messageId}`;
    }

    const historyMessage = historyMatches[0]!;
    const receiptIds = [
      ...new Set(
        [historyMessage.id, historyMessage.providerMessageId].filter(
          (value): value is string =>
            typeof value === "string" && value.length > 0,
        ),
      ),
    ];

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const conversationResult = await client.query<{ state: string }>(
        "SELECT state FROM conversations WHERE id = $1 FOR UPDATE",
        [message.conversation_id],
      );
      if (conversationResult.rowCount !== 1) {
        await client.query("COMMIT");
        return `outbound-echo:manual:${messageId}`;
      }

      const lockedMessageResult = await client.query<LockedMessage>(
        `SELECT id, conversation_id, provider_message_id,
                raw_payload->>'providerContactId' AS provider_contact_id,
                raw_payload->>'ownOutboundReplyId' AS own_outbound_reply_id,
                occurred_at, created_at
         FROM messages
         WHERE id = $1 AND conversation_id = $2
           AND direction = 'outbound' AND provider = 'sendpulse'
         FOR UPDATE`,
        [messageId, message.conversation_id],
      );
      const lockedMessage = lockedMessageResult.rows[0];
      if (lockedMessage === undefined) {
        await client.query("COMMIT");
        return `outbound-echo:manual:${messageId}`;
      }

      const replies = await client.query<{
        id: string;
        provider_message_id: string;
      }>(
        `SELECT id, provider_message_id
         FROM outbound_replies
         WHERE conversation_id = $1 AND status = 'sent'
           AND provider_message_id = ANY($2::text[])`,
        [message.conversation_id, receiptIds],
      );
      if (replies.rowCount !== 1) {
        await client.query("COMMIT");
        return `outbound-echo:manual:${messageId}`;
      }

      const reply = replies.rows[0]!;
      if (lockedMessage.own_outbound_reply_id === reply.id) {
        await client.query("COMMIT");
        return `outbound-echo:own:${messageId}`;
      }
      if (lockedMessage.own_outbound_reply_id !== null) {
        await client.query("COMMIT");
        return `outbound-echo:manual:${messageId}`;
      }

      const conversation = conversationResult.rows[0]!;
      let resumed = false;
      if (conversation.state === "PRELUATA_MANUAL") {
        const latestControlAudit = await client.query<{
          actor_id: string;
          observation_message_id: string | null;
          previous_state: string | null;
        }>(
          `SELECT actor_id,
                  details->>'observationMessageId' AS observation_message_id,
                  details->>'previousState' AS previous_state
           FROM audit_log
           WHERE entity_type = 'conversation' AND entity_id = $1
             AND action IN ('manual_takeover', 'ai_resumed')
           ORDER BY created_at DESC
           LIMIT 1`,
          [message.conversation_id],
        );
        const latestAudit = latestControlAudit.rows[0];
        if (
          latestAudit?.actor_id === "meta" &&
          latestAudit.previous_state === "AI_ACTIVE" &&
          latestAudit.observation_message_id === messageId
        ) {
          const laterMessage = await client.query(
            `SELECT 1
             FROM messages AS later
             WHERE later.conversation_id = $1
               AND (later.occurred_at, later.created_at, later.id) >
                   (SELECT occurred_at, created_at, id FROM messages WHERE id = $2)
             LIMIT 1`,
            [
              message.conversation_id,
              messageId,
            ],
          );
          resumed = laterMessage.rowCount === 0;
        }
      }

      await client.query(
        `UPDATE messages
         SET raw_payload = COALESCE(raw_payload, '{}'::jsonb) ||
             jsonb_build_object(
               'ownOutboundReplyId', $2::text,
               'receiptProviderMessageId', $3::text
             )
         WHERE id = $1`,
        [messageId, reply.id, reply.provider_message_id],
      );
      if (resumed) {
        await client.query(
          `UPDATE conversations
           SET state = 'AI_ACTIVE', manual_pause_until = NULL,
               updated_at = now()
           WHERE id = $1 AND state = 'PRELUATA_MANUAL'`,
          [message.conversation_id],
        );
        await salesStateStore.resumeAiAfterOwnOutboundEcho(
          message.conversation_id,
          client,
        );
      }
      await client.query(
        `INSERT INTO audit_log
           (actor_type, actor_id, action, entity_type, entity_id, details)
         VALUES ('system', 'sendpulse', 'own_outbound_echo_reconciled',
                 'conversation', $1, $2::jsonb)`,
        [
          message.conversation_id,
          JSON.stringify({
            ownReplyId: reply.id,
            resumed,
            receiptIdentityVerified: true,
          }),
        ],
      );
      await client.query("COMMIT");
      return `outbound-echo:own:${messageId}`;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
}
