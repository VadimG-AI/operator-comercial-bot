import { z } from "zod";

const externalIdSchema = z
  .union([z.string().min(1), z.number().finite()])
  .transform(String);

const textSchema = z.union([
  z.string(),
  z.object({ body: z.string() }).passthrough(),
]).nullable();

const eventSchema = z
  .object({
    info: z
      .object({
        message: z
          .object({
            channel_data: z
              .object({
                message_id: externalIdSchema.optional(),
                message: z
                  .object({
                    id: externalIdSchema.optional(),
                    mid: externalIdSchema.optional(),
                    text: textSchema.optional(),
                    attachments: z
                      .array(z.unknown())
                      .nullish()
                      .transform((attachments) => attachments ?? []),
                    sticker_id: externalIdSchema.nullable().optional(),
                    timestamp: z.number().optional(),
                  })
                  .passthrough(),
                referral: z.unknown().optional(),
              })
              .passthrough(),
          })
          .passthrough(),
      })
      .passthrough()
      .nullable(),
    service: z.enum(["instagram", "messenger"]),
    title: z.enum(["incoming_message", "outgoing_message", "comment_entry"]),
    bot: z
      .object({
        external_id: externalIdSchema,
        id: z.string().min(1),
      })
      .passthrough(),
    contact: z
      .object({
        id: z.string().min(1),
        last_message: z.string().optional(),
      })
      .passthrough(),
    date: z.number().finite(),
  })
  .passthrough();

const webhookSchema = z.array(eventSchema).length(1);

export type SendPulseEvent = {
  sourceTitle: "incoming_message" | "outgoing_message" | "comment_entry";
  direction: "inbound" | "outbound";
  channel: "instagram" | "messenger";
  botId: string;
  pageId: string;
  providerContactId: string;
  providerMessageId: string;
  text: string;
  hasAttachments?: boolean;
  occurredAt: Date;
  referral?: unknown;
  raw: unknown;
};

function normalizeText(
  value: z.infer<typeof textSchema> | undefined,
): string | undefined {
  const text =
    typeof value === "string"
      ? value
      : value === null
        ? undefined
        : value?.body;
  return typeof text === "string" && text.trim().length > 0 ? text : undefined;
}

function providerDate(value: number): Date {
  return new Date(value < 1_000_000_000_000 ? value * 1_000 : value);
}

export function parseSendPulseEvent(payload: unknown): SendPulseEvent {
  const parsed = webhookSchema.parse(payload)[0];
  if (parsed === undefined) {
    throw new Error("SendPulse webhook must contain exactly one event");
  }

  const isCommentEntry = parsed.title === "comment_entry";
  const channelData = parsed.info?.message.channel_data;
  const providerMessageId = isCommentEntry
    ? `flow:${parsed.title}:${parsed.contact.id}:${parsed.date}`
    : channelData?.message_id ??
      channelData?.message.id ??
      channelData?.message.mid;
  if (providerMessageId === undefined) {
    throw new Error("SendPulse message event is missing provider message ID");
  }

  const hasAttachments =
    (channelData?.message.attachments.length ?? 0) > 0 ||
    channelData?.message.sticker_id != null;
  const text = isCommentEntry
    ? parsed.contact.last_message
    : normalizeText(channelData?.message.text) ??
      (hasAttachments
        ? "[unsupported-attachment]"
        : parsed.title === "outgoing_message"
          ? undefined
          : parsed.contact.last_message);
  if (text === undefined || text.trim().length === 0) {
    throw new Error("SendPulse message event is missing text");
  }

  return {
    sourceTitle: parsed.title,
    direction: parsed.title === "outgoing_message" ? "outbound" : "inbound",
    channel: parsed.service,
    botId: parsed.bot.id,
    pageId: parsed.bot.external_id,
    providerContactId: parsed.contact.id,
    providerMessageId,
    text,
    hasAttachments,
    occurredAt: providerDate(parsed.date),
    ...(channelData?.referral === undefined
      ? {}
      : { referral: channelData.referral }),
    raw: payload,
  };
}

type SendPulsePayloadDiagnostic = {
  batchSize: number;
  eventKind: "incoming_message" | "outgoing_message" | "comment_entry" | "unsupported";
  service: "messenger" | "instagram" | "unsupported";
  hasInfo: boolean;
  hasChannelMessage: boolean;
  hasMessageId: boolean;
  hasMid: boolean;
  textShape: "string" | "body_object" | "null" | "missing" | "other";
  hasAttachments: boolean;
  hasLastMessage: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isProviderId(value: unknown): boolean {
  return (
    (typeof value === "string" && value.length > 0) ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export function describeSendPulsePayload(
  payload: unknown,
): SendPulsePayloadDiagnostic {
  const batchSize = Array.isArray(payload) ? Math.min(payload.length, 100) : 0;
  const event = Array.isArray(payload) && isRecord(payload[0]) ? payload[0] : {};
  const info = isRecord(event.info) ? event.info : undefined;
  const infoMessage = info && isRecord(info.message) ? info.message : undefined;
  const channelData =
    infoMessage && isRecord(infoMessage.channel_data)
      ? infoMessage.channel_data
      : undefined;
  const channelMessage =
    channelData && isRecord(channelData.message) ? channelData.message : undefined;
  const contact = isRecord(event.contact) ? event.contact : undefined;
  const rawText =
    channelMessage && hasOwn(channelMessage, "text")
      ? channelMessage.text
      : undefined;

  let textShape: SendPulsePayloadDiagnostic["textShape"] = "missing";
  if (channelMessage && hasOwn(channelMessage, "text")) {
    if (rawText === null) {
      textShape = "null";
    } else if (typeof rawText === "string") {
      textShape = "string";
    } else if (isRecord(rawText) && typeof rawText.body === "string") {
      textShape = "body_object";
    } else {
      textShape = "other";
    }
  }

  const hasMessageId =
    isProviderId(channelData?.message_id) ||
    isProviderId(channelMessage?.id) ||
    isProviderId(channelMessage?.mid);
  const hasAttachments =
    (channelMessage &&
      Array.isArray(channelMessage.attachments) &&
      channelMessage.attachments.length > 0) ||
    isProviderId(channelMessage?.sticker_id);

  return {
    batchSize,
    eventKind:
      event.title === "incoming_message" ||
      event.title === "outgoing_message" ||
      event.title === "comment_entry"
        ? event.title
        : "unsupported",
    service:
      event.service === "messenger" || event.service === "instagram"
        ? event.service
        : "unsupported",
    hasInfo: info !== undefined,
    hasChannelMessage: channelMessage !== undefined,
    hasMessageId,
    hasMid: isProviderId(channelMessage?.mid),
    textShape,
    hasAttachments: Boolean(hasAttachments),
    hasLastMessage: contact !== undefined && hasOwn(contact, "last_message"),
  };
}
