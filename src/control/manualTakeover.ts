import type { Pool } from "pg";

import type { OutboundObservation } from "../domain/types.js";
import { OPERATOR_PAUSE_MS, claimHumanOwnership } from "../conversation/ownership.js";
import { createSalesStateStore } from "../conversation/salesState.js";
import { closeDraftWindow } from "../db/conversationWorkflowRepository.js";
import { redactPii, redactUnknown } from "../workers/redactPii.js";

export type ManualTakeoverService = {
  observeOutboundMessage(
    event: OutboundObservation,
  ): Promise<"own" | "manual">;
  takeOverConversation(
    id: string,
    until: Date,
    source: "meta" | "dashboard",
  ): Promise<void>;
};

export type ManualTakeoverServiceOptions = {
  reconcileOutboundEchoes?: boolean;
};

export function createManualTakeoverService(
  pool: Pool,
  options: ManualTakeoverServiceOptions = {},
): ManualTakeoverService {
  const salesStateStore = createSalesStateStore(pool);

  async function takeOverConversation(
    id: string,
    until: Date,
    source: "meta" | "dashboard",
    observation?: OutboundObservation,
  ): Promise<void> {
    const takeoverAt = observation?.observedAt ?? new Date();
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
      const providerObservationPredatesCurrentCycle =
        observation !== undefined &&
        existingEscalation?.state === "NEEDS_OPERATOR" &&
        existingEscalation.escalation_requested_at !== null &&
        observation.observedAt < existingEscalation.escalation_requested_at;
      const preserveCurrentEscalation =
        hasCurrentEscalation && !providerObservationPredatesCurrentCycle;
      const escalationReasonCode = preserveCurrentEscalation
        ? existingEscalation?.escalation_reason_code ?? "manual_takeover"
        : "manual_takeover";
      const escalationRequestedAt = preserveCurrentEscalation
        ? existingEscalation?.escalation_requested_at ?? takeoverAt
        : takeoverAt;
      const humanTakeoverAt = existingEscalation?.state === "PRELUATA_MANUAL"
        ? existingEscalation.human_takeover_at ?? takeoverAt
        : takeoverAt;
      let observationMessageId: string | undefined;
      if (observation !== undefined) {
        const sanitizedPayload = redactUnknown(observation.payload);
        const normalizedPayload = {
          ...(typeof sanitizedPayload === "object" &&
          sanitizedPayload !== null &&
          !Array.isArray(sanitizedPayload)
            ? sanitizedPayload
            : {}),
          providerContactId: observation.providerContactId,
          channel: observation.channel,
        };
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO messages
             (conversation_id, direction, provider, channel, provider_message_id,
              body, occurred_at, raw_payload)
           VALUES ($1, 'outbound', $2, $3, $4, $5, $6, $7::jsonb)
           ON CONFLICT (provider, channel, provider_message_id) DO NOTHING
           RETURNING id`,
          [
            id,
            observation.provider,
            observation.channel,
            observation.providerMessageId,
            redactPii(observation.text),
            observation.observedAt,
            JSON.stringify(normalizedPayload),
          ],
        );
        if (inserted.rowCount === 0) {
          await client.query("COMMIT");
          return;
        }
        observationMessageId = inserted.rows[0]!.id;
        if (options.reconcileOutboundEchoes === true && observation.provider === "sendpulse") {
          await client.query(
            `INSERT INTO jobs (job_type, payload, effect_key)
             VALUES ('RECONCILE_OUTBOUND_ECHO', $1::jsonb, $2)
             ON CONFLICT (effect_key) DO NOTHING`,
            [
              JSON.stringify({ messageId: observationMessageId }),
              `reconcile-outbound-echo:${observationMessageId}`,
            ],
          );
        }
      }
      const updated = await client.query(
        `UPDATE conversations
         SET state = 'PRELUATA_MANUAL',
             manual_pause_until = $2,
             escalation_reason_code = $3,
             escalation_requested_at = $4,
             human_takeover_at = $5,
             updated_at = now()
         WHERE id = $1`,
        [id, until, escalationReasonCode, escalationRequestedAt, humanTakeoverAt],
      );
      if (updated.rowCount !== 1) {
        throw new Error(`Conversation not found: ${id}`);
      }
      await salesStateStore.claimOwnership(
        id,
        claimHumanOwnership(source, source === "dashboard" ? null : until),
        client,
      );
      await client.query(
        `UPDATE outbound_replies
         SET status = 'suppressed', updated_at = now()
         WHERE conversation_id = $1
           AND status IN ('pending', 'approved', 'retry')`,
        [id],
      );
      await closeDraftWindow(client, id);
      await client.query(
        `INSERT INTO audit_log
           (actor_type, actor_id, action, entity_type, entity_id, details)
         VALUES ('human', $2, 'manual_takeover', 'conversation', $1, $3::jsonb)`,
        [
          id,
          source,
          JSON.stringify({
            until: until.toISOString(),
            previousState: previous.rows[0]?.state,
            ...(observationMessageId === undefined
              ? {}
              : { observationMessageId }),
          }),
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    takeOverConversation,

    async observeOutboundMessage(event) {
      const own = await pool.query(
        `SELECT 1
         FROM outbound_replies AS reply
         LEFT JOIN shadow_reviews AS review
           ON reply.effect_key = 'shadow-review-reply:' || review.id::text
         JOIN messages AS target ON target.id = COALESCE(
           review.inbound_message_id,
           CASE
             WHEN reply.effect_key ~ '^follow-up:[0-9a-fA-F-]{36}:[12]$'
               THEN split_part(reply.effect_key, ':', 2)::uuid
           END
         )
         WHERE reply.provider_message_id = $1
           AND reply.channel = $2
           AND reply.status = 'sent'
           AND target.provider = $3
           AND target.channel = $2
         LIMIT 1`,
        [event.providerMessageId, event.channel, event.provider],
      );
      if (own.rowCount === 1) {
        return "own";
      }

      const conversation = await pool.query<{ conversation_id: string }>(
        `SELECT conversation_id
         FROM provider_links
         WHERE provider = $1
           AND channel = $2
           AND external_id = $3
           AND conversation_id IS NOT NULL
         LIMIT 1`,
        [event.provider, event.channel, event.providerContactId],
      );
      const conversationId = conversation.rows[0]?.conversation_id;
      if (conversationId !== undefined) {
        // Pauza AI după mesajul operatorului: 60 min (decizia proprietarului 12.11.2026, audit G-6).
        const until = new Date(event.observedAt.getTime() + OPERATOR_PAUSE_MS);
        await takeOverConversation(conversationId, until, "meta", event);
      }
      return "manual";
    },
  };
}
