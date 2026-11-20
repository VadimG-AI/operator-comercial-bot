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
        referral: z.unknown().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const feedChangeSchema = z
  .object({
    field: z.string(),
    value: z
      .object({
        item: z.string().optional(),
        verb: z.string().optional(),
        comment_id: z.string().optional(),
        post_id: z.string().optional(),
        sender_id: z.string().optional(),
        message: z.string().optional(),
        created_time: z.number().finite().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const webhookSchema = z
  .object({
    object: z.string(),
    entry: z.array(
      z
        .object({
          id: z.string().min(1),
          time: z.number().finite().optional(),
          messaging: z.array(messagingSchema).optional(),
          standby: z.array(messagingSchema).optional(),
          changes: z.array(feedChangeSchema).optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export type MetaWebhookOptions = {
  pageId: string;
  appId: string;
};

export function mapMetaWebhook(
  payload: unknown,
  options: MetaWebhookOptions,
): Array<InboundEvent | OutboundObservation> {
  const webhook = webhookSchema.parse(payload);
  if (webhook.object !== "page") {
    return [];
  }

  const events: Array<InboundEvent | OutboundObservation> = [];
  for (const entry of webhook.entry) {
    if (entry.id !== options.pageId) {
      continue;
    }
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (
        change.field !== "feed" ||
        value.item !== "comment" ||
        value.verb !== "add" ||
        typeof value.comment_id !== "string" ||
        value.comment_id.trim().length === 0 ||
        typeof value.post_id !== "string" ||
        value.post_id.trim().length === 0 ||
        typeof value.sender_id !== "string" ||
        value.sender_id === options.pageId ||
        typeof value.message !== "string" ||
        value.message.trim().length === 0
      ) {
        continue;
      }
      const commentId = value.comment_id.trim();
      const postId = value.post_id.trim();
      const rawTimestamp = value.created_time ?? entry.time ?? Date.now();
      const occurredAt = new Date(rawTimestamp < 1_000_000_000_000 ? rawTimestamp * 1_000 : rawTimestamp);
      const normalizedPayload = {
        channel: "facebook_comment",
        direction: "inbound",
        providerContactId: `comment:${commentId}`,
        providerMessageId: commentId,
        text: value.message.trim(),
        hasAttachments: false,
        pageId: entry.id,
        referral: { source: "COMMENT", post_id: postId },
        commentContext: { commentId, postId },
        raw: change,
      };
      events.push({
        provider: "meta",
        providerEventId: `${entry.id}:feed:${commentId}:add`,
        eventType: "message.inbound",
        occurredAt,
        payload: normalizedPayload,
      });
    }
    for (const item of [...(entry.messaging ?? []), ...(entry.standby ?? [])]) {
      const message = item.message;
      if (message === undefined || message.is_deleted === true) {
        continue;
      }
      const isEcho = message.is_echo === true;
      if (isEcho && String(message.app_id) === options.appId) {
        continue;
      }

      const hasAttachments = (message.attachments?.length ?? 0) > 0;
      const text =
        message.text !== undefined && message.text.trim().length > 0
          ? message.text
          : hasAttachments
            ? "[unsupported-attachment]"
            : undefined;
      if (text === undefined) {
        continue;
      }

      const providerContactId = isEcho ? item.recipient.id : item.sender.id;
      const occurredAt = new Date(item.timestamp);
      const normalizedPayload = {
        channel: "messenger",
        direction: isEcho ? "outbound" : "inbound",
        providerContactId,
        providerMessageId: message.mid,
        text,
        hasAttachments,
        pageId: entry.id,
        ...(message.referral === undefined ? {} : { referral: message.referral }),
        raw: item,
      };

      events.push(
        isEcho
          ? {
              kind: "outbound_observation",
              provider: "meta",
              botId: entry.id,
              channel: "messenger",
              providerContactId,
              providerMessageId: message.mid,
              text,
              observedAt: occurredAt,
              payload: normalizedPayload,
            }
          : {
              provider: "meta",
              providerEventId: `${entry.id}:messenger:${message.mid}`,
              eventType: "message.inbound",
              occurredAt,
              payload: normalizedPayload,
            },
      );
    }
  }
  return events;
}
