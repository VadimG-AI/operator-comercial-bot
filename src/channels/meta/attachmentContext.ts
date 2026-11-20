export type AttachmentUnsupportedReason =
  | "audio"
  | "video"
  | "file"
  | "invalid_url"
  | "unknown";

export type AttachmentContext =
  | { kind: "none" }
  | { kind: "reaction" }
  | { kind: "image"; imageUrl: string }
  | { kind: "unsupported"; reason: AttachmentUnsupportedReason };

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function attachmentType(attachment: unknown): string | null {
  if (!isRecord(attachment) || typeof attachment.type !== "string") return null;
  return attachment.type.trim().toLocaleLowerCase("en-US");
}

function attachmentPayload(attachment: unknown): UnknownRecord | null {
  if (!isRecord(attachment) || !isRecord(attachment.payload)) return null;
  return attachment.payload;
}

function isReactionType(type: string | null): boolean {
  return type === "sticker" || type === "like" || type === "reaction";
}

function stickerUrl(attachment: unknown): string | null {
  if (!isReactionType(attachmentType(attachment))) return null;
  const value = attachmentPayload(attachment)?.url;
  return typeof value === "string" ? value.trim() : null;
}

function isStickerImage(attachment: unknown, attachments: readonly unknown[]): boolean {
  if (attachmentType(attachment) !== "image") return false;
  const payload = attachmentPayload(attachment);
  if (payload === null) return false;
  if (payload.sticker_id !== undefined && payload.sticker_id !== null) return true;

  const imageUrl = typeof payload.url === "string" ? payload.url.trim() : null;
  return imageUrl !== null && attachments.some((candidate) => stickerUrl(candidate) === imageUrl);
}

function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" && url.hostname.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function unsupportedReason(
  attachment: unknown,
  attachments: readonly unknown[],
): AttachmentUnsupportedReason | null {
  const type = attachmentType(attachment);
  if (type === "audio" || type === "video" || type === "file") return type;
  if (type === "image" && isStickerImage(attachment, attachments)) return null;
  if (type === "image") {
    return safeHttpsUrl(attachmentPayload(attachment)?.url) === null
      ? "invalid_url"
      : null;
  }
  if (isReactionType(type)) return null;
  return "unknown";
}

export function classifyMetaAttachments(attachments: unknown): AttachmentContext {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { kind: "none" };
  }

  for (const attachment of attachments) {
    const reason = unsupportedReason(attachment, attachments);
    if (reason !== null) return { kind: "unsupported", reason };
  }

  for (const attachment of attachments) {
    if (
      attachmentType(attachment) !== "image" ||
      isStickerImage(attachment, attachments)
    ) continue;
    const imageUrl = safeHttpsUrl(attachmentPayload(attachment)?.url);
    if (imageUrl !== null) return { kind: "image", imageUrl };
  }

  if (attachments.some((attachment) => {
    const type = attachmentType(attachment);
    return isReactionType(type) || isStickerImage(attachment, attachments);
  })) {
    return { kind: "reaction" };
  }

  return { kind: "none" };
}

export function classifyMetaAttachmentPayload(rawPayload: unknown): AttachmentContext {
  if (!isRecord(rawPayload)) return { kind: "none" };

  if (Array.isArray(rawPayload.attachments)) {
    return classifyMetaAttachments(rawPayload.attachments);
  }

  const raw = isRecord(rawPayload.raw) ? rawPayload.raw : null;
  const message = raw !== null && isRecord(raw.message) ? raw.message : null;
  const attachments = message?.attachments ?? raw?.attachments;
  if (Array.isArray(attachments)) return classifyMetaAttachments(attachments);

  if (message?.sticker_id !== undefined && message.sticker_id !== null) {
    return classifyMetaAttachments([
      { type: "sticker", payload: { sticker_id: message.sticker_id } },
    ]);
  }

  return rawPayload.hasAttachments === true
    ? { kind: "unsupported", reason: "unknown" }
    : { kind: "none" };
}
