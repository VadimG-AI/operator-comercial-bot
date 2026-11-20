import { z } from "zod";

import type { InboundEvent, OutboundObservation } from "../../domain/types.js";

const messagingSchema = z
  .object({
    sender: z.object({ id: z.string().min(1) }).passthrough(),
    recipient: z.object({ id: z.string().min(1) }).passthrough(),
    timestamp: z.number().finite(),
    message: z
      .object({
        mid: z.string().min(1),
        text: z.string().optional(),
        is_echo: z.boolean().optional(),
        is_deleted: z.boolean().optional(),
        app_id: z.union([z.string(), z.number()]).optional(),
        attachments: z.array(z.unknown()).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const webhookSchema = z.object({
  object: z.string(),
  entry: z.array(
    z.object({
      id: z.string().min(1),
      time: z.number().finite().optional(),
      messaging: z.array(messagingSchema).optional(),
    }).passthrough(),
  ),
}).passthrough();

export type InstagramWebhookOptions = {
  appId: string;
  businessId: string;
};

export type InstagramWebhookMapping = {
  events: Array<InboundEvent | OutboundObservation>;
  rejectedBusinessEntries: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mapInstagramWebhook(
  payload: unknown,
  options: InstagramWebhookOptions,
): InstagramWebhookMapping {
  if (isRecord(payload) && typeof payload.object === "string" && payload.object !== "instagram") {
    return { events: [], rejectedBusinessEntries: 0 };
  }

  const webhook = webhookSchema.parse(payload);
  if (webhook.object !== "instagram") {
    return { events: [], rejectedBusinessEntries: 0 };
  }

  const events: Array<InboundEvent | OutboundObservation> = [];
  let rejectedBusinessEntries = 0;
  for (const entry of webhook.entry) {
    if (entry.id !== options.businessId) {
      rejectedBusinessEntries += 1;
      continue;
    }

    for (const item of entry.messaging ?? []) {
      const message = item.message;
      if (message === undefined || message.is_deleted === true) continue;

      const isEcho = message.is_echo === true;
      if (isEcho && String(message.app_id) === options.appId) continue;

      const attachments = message.attachments ?? [];
      const hasAttachments = attachments.length > 0;
      const text =
        message.text !== undefined && message.text.trim().length > 0
          ? message.text
          : hasAttachments
            ? "[unsupported-attachment]"
            : undefined;
      if (text === undefined) continue;

      const providerContactId = isEcho ? item.recipient.id : item.sender.id;
      const occurredAt = new Date(item.timestamp);
      const normalizedPayload = {
        botId: options.businessId,
        channel: "instagram",
        direction: isEcho ? "outbound" : "inbound",
        providerContactId,
        providerMessageId: message.mid,
        text,
        hasAttachments,
        ...(hasAttachments ? { attachments } : {}),
        businessId: options.businessId,
        raw: item,
      };

      events.push(
        isEcho
          ? {
              kind: "outbound_observation",
              provider: "meta",
              botId: options.businessId,
              channel: "instagram",
              providerContactId,
              providerMessageId: message.mid,
              text,
              observedAt: occurredAt,
              payload: normalizedPayload,
            }
          : {
              provider: "meta",
              providerEventId: `${options.businessId}:instagram:${message.mid}`,
              eventType: "message.inbound",
              occurredAt,
              payload: normalizedPayload,
            },
      );
    }
  }

  return { events, rejectedBusinessEntries };
}
