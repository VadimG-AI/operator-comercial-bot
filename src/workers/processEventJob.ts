import type { Pool, PoolClient } from "pg";

import { hardHandoffReason } from "../ai/sellerV3.js";
import { classifyMetaAttachmentPayload } from "../channels/meta/attachmentContext.js";
import { createSalesStateStore, type SalesStateStore } from "../conversation/salesState.js";
import {
  closeDraftWindow,
  operatorHandoffMappingForReason,
  recordOperatorHandoff,
  scheduleDraftWindow,
} from "../db/conversationWorkflowRepository.js";
import type { JobRecord } from "../queue/types.js";

type InboundEventRow = {
  id: string;
  provider: string;
  event_type: string;
  occurred_at: Date;
  raw_payload: unknown;
  processed_at: Date | null;
};

type ProviderLinkRow = {
  contact_id: string | null;
  conversation_id: string | null;
};

type PersistedInboundMessageRow = {
  id: string;
  conversation_id: string;
  occurred_at: Date;
};

type DraftWindowRow = {
  generation: string;
  status: "open" | "generating" | "closed";
  first_inbound_at: Date;
  due_at: Date;
  latest_inbound_message_id: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid inbound event: ${name} must be a non-empty string`);
  }
  return value;
}

function inboundEventIdFor(job: JobRecord): string {
  if (job.jobType !== "PROCESS_EVENT") {
    throw new Error(`Unsupported job type: ${job.jobType}`);
  }
  if (!isRecord(job.payload)) {
    throw new Error("Invalid PROCESS_EVENT payload: expected an object");
  }
  return requiredText(job.payload.inboundEventId, "inboundEventId");
}

function receiptFor(inboundEventId: string): string {
  return `process-event:${inboundEventId}`;
}

export const SHADOW_QUIET_DEBOUNCE_SECONDS = 8;
export const SHADOW_WINDOW_MAX_SECONDS = 20;

function shadowDueAt(latestInboundAt: Date, firstInboundAt: Date): Date {
  const quietDueAt = latestInboundAt.getTime() + SHADOW_QUIET_DEBOUNCE_SECONDS * 1_000;
  const maximumDueAt = firstInboundAt.getTime() + SHADOW_WINDOW_MAX_SECONDS * 1_000;
  return new Date(Math.min(quietDueAt, maximumDueAt));
}

async function enqueueShadowReviewJob(
  client: PoolClient,
  conversationId: string,
  generation: number,
  dueAt: Date,
): Promise<void> {
  await client.query(
    `INSERT INTO jobs (job_type, state, payload, effect_key, next_attempt_at)
     VALUES ('GENERATE_SHADOW_REVIEW', 'queued', $1::jsonb, $2, $3)
     ON CONFLICT (effect_key) DO NOTHING`,
    [
      JSON.stringify({ conversationId, generation }),
      `generate-shadow-review:${conversationId}:${generation}`,
      dueAt,
    ],
  );
}

async function scheduleShadowReviewForMessage(
  client: PoolClient,
  message: PersistedInboundMessageRow,
  replay: boolean,
): Promise<void> {
  const windowResult = await client.query<DraftWindowRow>(
    `SELECT generation::text, status, first_inbound_at, due_at,
            latest_inbound_message_id
     FROM conversation_draft_windows
     WHERE conversation_id = $1
     FOR UPDATE`,
    [message.conversation_id],
  );
  const current = windowResult.rows[0];

  if (replay && current !== undefined) {
    if (
      current.status === "closed" ||
      current.latest_inbound_message_id !== message.id
    ) {
      return;
    }
    const generation = Number(current.generation);
    await enqueueShadowReviewJob(
      client,
      message.conversation_id,
      generation,
      current.due_at,
    );
    return;
  }

  const firstInboundAt =
    current !== undefined && current.status !== "closed"
      ? current.first_inbound_at
      : message.occurred_at;
  const dueAt = shadowDueAt(message.occurred_at, firstInboundAt);
  const scheduled = await scheduleDraftWindow(client, {
    conversationId: message.conversation_id,
    latestInboundMessageId: message.id,
    latestInboundAt: message.occurred_at,
    firstInboundAt,
    dueAt,
  });
  await enqueueShadowReviewJob(
    client,
    message.conversation_id,
    scheduled.generation,
    scheduled.dueAt,
  );
}

export type ProcessEventJobOptions = {
  shadowEnabled?: boolean;
  sellerEngine?: "v3" | "v4";
};

async function resolveV4InboundOwnership(
  client: PoolClient,
  salesStateStore: SalesStateStore,
  conversationId: string,
  inboundMessageId: string,
  now: Date,
) {
  const conversation = await client.query<{
    state: string;
    manual_pause_until: Date | null;
  }>(
    `SELECT state, manual_pause_until FROM conversations WHERE id=$1 FOR UPDATE`,
    [conversationId],
  );
  const before = conversation.rows[0];
  const ownership = await salesStateStore.resolveInboundOwnership(
    conversationId,
    now,
    client,
    inboundMessageId,
  );
  if (
    before?.state === "PRELUATA_MANUAL" &&
    before.manual_pause_until !== null &&
    ownership?.owner === "ai"
  ) {
    await client.query(
      `UPDATE conversations
       SET state='AI_ACTIVE', human_takeover_at=NULL, manual_pause_until=NULL,
           escalation_reason_code=NULL, escalation_requested_at=NULL, updated_at=now()
       WHERE id=$1 AND state='PRELUATA_MANUAL' AND manual_pause_until IS NOT NULL`,
      [conversationId],
    );
  }
  return ownership;
}

function immediateReasonFor(
  sellerEngine: "v3" | "v4",
  rawPayload: Record<string, unknown>,
  text: string,
): string | undefined {
  if (sellerEngine === "v3") {
    return rawPayload.hasAttachments === true
      ? "context_has_attachments"
      : hardHandoffReason(text);
  }
  const hardReason = hardHandoffReason(text);
  if (hardReason !== undefined) return hardReason;
  return classifyMetaAttachmentPayload(rawPayload).kind === "unsupported"
    ? "context_has_attachments"
    : undefined;
}

export function createProcessEventJobHandler(
  pool: Pool,
  options: ProcessEventJobOptions = {},
) {
  const sellerEngine = options.sellerEngine ?? "v3";
  const salesStateStore = sellerEngine === "v4" ? createSalesStateStore(pool) : undefined;
  return async (job: JobRecord): Promise<string> => {
    const inboundEventId = inboundEventIdFor(job);
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      const eventResult = await client.query<InboundEventRow>(
        `SELECT id, provider, event_type, occurred_at, raw_payload, processed_at
         FROM inbound_events
         WHERE id = $1
         FOR UPDATE`,
        [inboundEventId],
      );
      const event = eventResult.rows[0];
      if (event === undefined) {
        throw new Error(`Inbound event not found: ${inboundEventId}`);
      }

      if (event.processed_at !== null) {
        if (options.shadowEnabled === true) {
          if (!isRecord(event.raw_payload)) {
            throw new Error("Invalid inbound event: raw_payload must be an object");
          }
          const replayChannel = requiredText(event.raw_payload.channel, "channel");
          const replayText = requiredText(event.raw_payload.text, "text");
          const replayAttachment = classifyMetaAttachmentPayload(event.raw_payload);
          const replayScheduleable = sellerEngine === "v4"
            ? replayAttachment.kind !== "unsupported"
            : event.raw_payload.hasAttachments !== true;
          if (replayScheduleable && hardHandoffReason(replayText) === undefined) {
            const message = await client.query<PersistedInboundMessageRow>(
              `SELECT id, conversation_id, occurred_at
               FROM messages
               WHERE provider = $1 AND channel = $2 AND provider_message_id = $3
                 AND direction = 'inbound'
               FOR SHARE`,
              [
                event.provider,
                replayChannel,
                requiredText(event.raw_payload.providerMessageId, "providerMessageId"),
              ],
            );
            const persisted = message.rows[0];
            if (persisted !== undefined) {
              if (sellerEngine === "v4" && salesStateStore !== undefined) {
                await resolveV4InboundOwnership(
                  client,
                  salesStateStore,
                  persisted.conversation_id,
                  persisted.id,
                  new Date(),
                );
              }
              await scheduleShadowReviewForMessage(client, persisted, true);
            }
          }
        }
        await client.query("COMMIT");
        return receiptFor(event.id);
      }

      if (
        (event.provider !== "sendpulse" && event.provider !== "meta") ||
        event.event_type !== "message.inbound"
      ) {
        throw new Error(
          `Unsupported inbound event: provider=${event.provider}, event_type=${event.event_type}`,
        );
      }

      if (!isRecord(event.raw_payload)) {
        throw new Error("Invalid inbound event: raw_payload must be an object");
      }
      const channel = requiredText(event.raw_payload.channel, "channel");
      const providerContactId = requiredText(
        event.raw_payload.providerContactId,
        "providerContactId",
      );
      const providerMessageId = requiredText(
        event.raw_payload.providerMessageId,
        "providerMessageId",
      );
      const text = requiredText(event.raw_payload.text, "text");

      // Serialize identity creation so two distinct events for one provider
      // channel/contact pair cannot leave behind duplicate contacts or conversations.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `${event.provider}:${channel}:${providerContactId}`,
      ]);

      const linkResult = await client.query<ProviderLinkRow>(
        `SELECT contact_id, conversation_id
         FROM provider_links
         WHERE provider = $1 AND channel = $2 AND external_id = $3
         FOR UPDATE`,
        [event.provider, channel, providerContactId],
      );
      const providerLink = linkResult.rows[0];

      let contactId = providerLink?.contact_id ?? null;
      let conversationId = providerLink?.conversation_id ?? null;

      if (contactId === null && conversationId !== null) {
        const conversationContact = await client.query<{ contact_id: string | null }>(
          "SELECT contact_id FROM conversations WHERE id = $1 FOR UPDATE",
          [conversationId],
        );
        contactId = conversationContact.rows[0]?.contact_id ?? null;
      }

      if (contactId === null) {
        const contact = await client.query<{ id: string }>(
          "INSERT INTO contacts DEFAULT VALUES RETURNING id",
        );
        contactId = contact.rows[0]?.id ?? null;
        if (contactId === null) throw new Error("Contact insert returned no id");
      }

      if (conversationId === null) {
        const existingConversation = await client.query<{ id: string }>(
          `SELECT id
           FROM conversations
           WHERE contact_id = $1 AND state <> 'CLOSED'
           ORDER BY updated_at DESC, created_at DESC, id
           LIMIT 1
           FOR UPDATE`,
          [contactId],
        );
        conversationId = existingConversation.rows[0]?.id ?? null;
      } else if (providerLink?.contact_id === null) {
        await client.query(
          "UPDATE conversations SET contact_id = $2, updated_at = now() WHERE id = $1",
          [conversationId, contactId],
        );
      }

      if (conversationId === null) {
        const conversation = await client.query<{ id: string }>(
          "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
          [contactId],
        );
        conversationId = conversation.rows[0]?.id ?? null;
        if (conversationId === null) throw new Error("Conversation insert returned no id");
      }

      await client.query("SELECT id FROM conversations WHERE id = $1 FOR UPDATE", [
        conversationId,
      ]);

      await client.query(
        `INSERT INTO provider_links (provider, channel, external_id, contact_id, conversation_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (provider, channel, external_id) DO UPDATE
         SET contact_id = EXCLUDED.contact_id,
             conversation_id = EXCLUDED.conversation_id`,
        [event.provider, channel, providerContactId, contactId, conversationId],
      );

      const insertedMessage = await client.query<{ id: string }>(
        `INSERT INTO messages
           (conversation_id, direction, provider, channel, provider_message_id,
            body, occurred_at, raw_payload)
         VALUES ($1, 'inbound', $2, $3, $4, $5, $6, $7::jsonb)
         ON CONFLICT (provider, channel, provider_message_id) DO NOTHING
         RETURNING id`,
        [
          conversationId,
          event.provider,
          channel,
          providerMessageId,
          text,
          event.occurred_at,
          JSON.stringify(event.raw_payload),
        ],
      );

      const persistedMessageResult = await client.query<PersistedInboundMessageRow>(
        `SELECT id, conversation_id, occurred_at
         FROM messages
         WHERE provider = $1 AND channel = $2
           AND provider_message_id = $3 AND direction = 'inbound'
         FOR SHARE`,
        [event.provider, channel, providerMessageId],
      );
      const persistedMessage = persistedMessageResult.rows[0];
      if (persistedMessage === undefined) {
        throw new Error("Persisted inbound message not found after insert");
      }

      const salesState = sellerEngine === "v4" && salesStateStore !== undefined
        ? await resolveV4InboundOwnership(
            client,
            salesStateStore,
            conversationId,
            persistedMessage.id,
            new Date(),
          )
        : undefined;
      const immediateReason = immediateReasonFor(sellerEngine, event.raw_payload, text);
      if (immediateReason !== undefined) {
        await closeDraftWindow(client, conversationId);
        const transitioned = await client.query<{ id: string }>(
          `UPDATE conversations
           SET state = 'NEEDS_OPERATOR',
               escalation_reason_code = $2,
               escalation_requested_at = now(),
               human_takeover_at = NULL,
               manual_pause_until = NULL,
               updated_at = now()
           WHERE id = $1 AND state = 'AI_ACTIVE'
           RETURNING id`,
          [conversationId, immediateReason],
        );
        if (transitioned.rows[0] !== undefined) {
          if (sellerEngine === "v4" && salesStateStore !== undefined) {
            await salesStateStore.claimOwnership(
              conversationId,
              { owner: "operator_required", ownerSource: "ai", ownerUntil: null },
              client,
            );
          }
          const handoff = operatorHandoffMappingForReason(immediateReason);
          const orderWriteSwitch = await client.query<{ enabled: boolean }>(
            "SELECT enabled FROM runtime_switches WHERE key='AI_INREGISTREAZA_COMENZI'",
          );
          await recordOperatorHandoff(client, {
            conversationId,
            sourceInboundMessageId: persistedMessage.id,
            reasonCode: handoff.reasonCode,
            recommendedActionCode: handoff.recommendedActionCode,
            safeFlags: {
              hasAttachment: immediateReason === "context_has_attachments",
              requiresOrderLookup: false,
              requiresProductIdentification: false,
              orderWriteEnabled: orderWriteSwitch.rows[0]?.enabled ?? false,
              source: "deterministic_rule",
              language: "OTHER",
            },
          });
        }
        await client.query(
          `UPDATE outbound_replies SET status='suppressed',last_error_code=$2,updated_at=now()
           WHERE conversation_id=$1 AND status IN ('pending','approved','retry')`,
          [conversationId, immediateReason],
        );
        if (immediateReason === "context_has_attachments") {
          await client.query(
            `INSERT INTO audit_log(actor_type,action,entity_type,entity_id,details)
             VALUES('system','unsupported_media_received','conversation',$1,'{"reason":"context_has_attachments"}'::jsonb)`,
            [conversationId],
          );
        } else {
          await client.query(
            `INSERT INTO audit_log(actor_type,action,entity_type,entity_id,details)
             VALUES('system','deterministic_handoff_requested','conversation',$1,$2::jsonb)`,
            [
              conversationId,
              JSON.stringify({ reason: immediateReason, source: "deterministic_rule" }),
            ],
          );
        }
      } else if (
        options.shadowEnabled === true
      ) {
        await scheduleShadowReviewForMessage(
          client,
          persistedMessage,
          insertedMessage.rowCount !== 1,
        );
      }

      await client.query(
        "UPDATE inbound_events SET processed_at = now() WHERE id = $1 AND processed_at IS NULL",
        [event.id],
      );
      await client.query("COMMIT");
      return receiptFor(event.id);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
}
