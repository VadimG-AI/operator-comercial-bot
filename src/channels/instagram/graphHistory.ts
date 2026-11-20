import type { SendPulseConversationReader } from "../sendpulse/historyClient.js";

import type { SendPulseHistoryMessage } from "../sendpulse/historyClient.js";

export type InstagramGraphHistoryConfig = {
  pageId: string;
  businessId: string;
  pageAccessToken: string;
  graphVersion: string;
};

export type InstagramGraphHistoryOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  limit?: number;
};

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as JsonRecord;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function graphTimestamp(value: unknown): Date | undefined {
  if (typeof value !== "string") return undefined;
  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/i,
  );
  if (match === null) return undefined;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return undefined;
  }

  const timezone = match[8]!;
  if (timezone !== "Z" && timezone.toUpperCase() !== "Z") {
    const offset = timezone.slice(1).replace(":", "");
    if (Number(offset.slice(0, 2)) > 23 || Number(offset.slice(2, 4)) > 59) {
      return undefined;
    }
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp) : undefined;
}

function localMessage(value: unknown): SendPulseHistoryMessage | undefined {
  const message = record(value);
  if (
    message === undefined ||
    !nonEmptyString(message.id) ||
    (message.providerMessageId !== undefined &&
      !nonEmptyString(message.providerMessageId)) ||
    (message.text !== undefined && typeof message.text !== "string") ||
    !(message.occurredAt instanceof Date) ||
    !Number.isFinite(message.occurredAt.getTime()) ||
    (message.direction !== "inbound" && message.direction !== "outbound") ||
    typeof message.hasAttachments !== "boolean"
  ) {
    return undefined;
  }

  return {
    id: message.id,
    ...(message.providerMessageId === undefined
      ? {}
      : { providerMessageId: message.providerMessageId as string }),
    ...(message.text === undefined ? {} : { text: message.text as string }),
    occurredAt: new Date(message.occurredAt.getTime()),
    direction: message.direction,
    hasAttachments: message.hasAttachments,
  };
}

function graphMessage(
  value: unknown,
  contactId: string,
  businessId: string,
): SendPulseHistoryMessage | undefined {
  const message = record(value);
  const from = record(message?.from);
  if (
    message === undefined ||
    !nonEmptyString(message.id) ||
    from === undefined ||
    !nonEmptyString(from.id)
  ) {
    return undefined;
  }

  const isBusiness = from.id === businessId;
  const isContact = from.id === contactId;
  if (isBusiness === isContact) return undefined;

  const occurredAt = graphTimestamp(message.created_time);
  if (occurredAt === undefined) return undefined;

  if (
    message.message !== undefined &&
    message.message !== null &&
    typeof message.message !== "string"
  ) {
    return undefined;
  }
  let hasAttachments = false;
  if (message.attachments !== undefined && message.attachments !== null) {
    const attachments = record(message.attachments);
    if (
      !Array.isArray(attachments?.data) ||
      !attachments.data.every((attachment) => record(attachment) !== undefined)
    ) {
      return undefined;
    }
    hasAttachments = attachments.data.length > 0;
  }

  return {
    id: `graph:${message.id}`,
    providerMessageId: message.id,
    ...(typeof message.message === "string" && message.message.length > 0
      ? { text: message.message }
      : {}),
    occurredAt,
    direction: isBusiness ? "outbound" : "inbound",
    hasAttachments,
  };
}

function graphHistoryMessages(
  value: unknown,
  contactId: string,
  businessId: string,
): SendPulseHistoryMessage[] | undefined {
  const root = record(value);
  if (root === undefined || !Array.isArray(root.data) || root.data.length !== 1) {
    return undefined;
  }

  const conversation = record(root.data[0]);
  const conversationMessages = record(conversation?.messages);
  if (
    conversation === undefined ||
    !nonEmptyString(conversation.id) ||
    conversationMessages === undefined ||
    !Array.isArray(conversationMessages.data) ||
    conversationMessages.data.length === 0
  ) {
    return undefined;
  }

  const messagesByProviderId = new Map<string, SendPulseHistoryMessage>();
  const messages: SendPulseHistoryMessage[] = [];
  for (const rawMessage of conversationMessages.data) {
    const message = graphMessage(rawMessage, contactId, businessId);
    if (message === undefined || message.providerMessageId === undefined) return undefined;

    const existing = messagesByProviderId.get(message.providerMessageId);
    if (existing !== undefined) {
      if (
        existing.direction !== message.direction ||
        existing.occurredAt.getTime() !== message.occurredAt.getTime() ||
        existing.text !== message.text ||
        existing.hasAttachments !== message.hasAttachments
      ) {
        return undefined;
      }
      continue;
    }
    messagesByProviderId.set(message.providerMessageId, message);
    messages.push(message);
  }

  if (messages.length === 0 || !messages.some((message) => message.direction === "inbound")) {
    return undefined;
  }
  return messages;
}

function validConfig(config: InstagramGraphHistoryConfig): boolean {
  return (
    nonEmptyString(config.pageId) &&
    nonEmptyString(config.businessId) &&
    nonEmptyString(config.pageAccessToken) &&
    nonEmptyString(config.graphVersion)
  );
}

export function createInstagramGraphConversationReader(
  config: InstagramGraphHistoryConfig,
  localReader: SendPulseConversationReader,
  options: InstagramGraphHistoryOptions = {},
): SendPulseConversationReader {
  return {
    async getConversationHistory(contactId) {
      if (!nonEmptyString(contactId) || !validConfig(config)) return undefined;
      const timeoutMs = options.timeoutMs ?? 10_000;
      const limit = options.limit ?? 25;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
      if (!Number.isInteger(limit) || limit <= 0) return undefined;

      let localSnapshot;
      try {
        localSnapshot = await localReader.getConversationHistory(contactId);
      } catch {
        return undefined;
      }
      if (
        localSnapshot === undefined ||
        localSnapshot === null ||
        localSnapshot.complete !== true ||
        !Array.isArray(localSnapshot.messages)
      ) {
        return undefined;
      }

      const localMessages = localSnapshot.messages.map(localMessage);
      if (localMessages.some((message) => message === undefined)) return undefined;
      const sanitizedLocal = localMessages as SendPulseHistoryMessage[];

      const url = new URL(
        `https://graph.facebook.com/${config.graphVersion}/${config.pageId}/conversations`,
      );
      url.searchParams.set("platform", "instagram");
      url.searchParams.set("user_id", contactId);
      url.searchParams.set(
        "fields",
        `messages.limit(${limit}){id,from,created_time,message,attachments}`,
      );

      const fetchImpl = options.fetchImpl ?? globalThis.fetch;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(url, {
          headers: {
            Authorization: `Bearer ${config.pageAccessToken.trim()}`,
            Accept: "application/json",
          },
          signal: controller.signal,
        });
        if (!response.ok) return undefined;

        let document: unknown;
        try {
          document = await response.json();
        } catch {
          return undefined;
        }
        const graphMessages = graphHistoryMessages(document, contactId, config.businessId);
        if (graphMessages === undefined) return undefined;

        const knownProviderIds = new Set(
          sanitizedLocal.flatMap((message) =>
            message.providerMessageId === undefined ? [] : [message.providerMessageId],
          ),
        );
        const localByProviderId = new Map(
          sanitizedLocal.flatMap((message) =>
            message.providerMessageId === undefined
              ? []
              : [[message.providerMessageId, message] as const],
          ),
        );
        const merged = [...sanitizedLocal];
        for (const message of graphMessages) {
          const providerMessageId = message.providerMessageId;
          if (providerMessageId === undefined) return undefined;
          const localMatch = localByProviderId.get(providerMessageId);
          if (localMatch !== undefined) {
            if (localMatch.direction !== message.direction) return undefined;
            continue;
          }
          if (knownProviderIds.has(providerMessageId)) continue;
          knownProviderIds.add(providerMessageId);
          merged.push(message);
        }
        merged.sort((left, right) => {
          const newestFirst = right.occurredAt.getTime() - left.occurredAt.getTime();
          if (newestFirst !== 0) return newestFirst;
          return (left.providerMessageId ?? left.id).localeCompare(
            right.providerMessageId ?? right.id,
          );
        });
        return { messages: merged, complete: true };
      } catch {
        return undefined;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
