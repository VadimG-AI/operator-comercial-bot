type JsonRecord = Record<string, unknown>;

export type SendPulseHistoryMessage = {
  id: string;
  providerMessageId?: string;
  text?: string;
  occurredAt: Date;
  direction: "inbound" | "outbound";
  hasAttachments: boolean;
};

export type SendPulseHistorySnapshot = {
  messages: SendPulseHistoryMessage[];
  complete: boolean;
};

export type SendPulseConversationReader = {
  getConversationHistory(
    contactId: string,
  ): Promise<SendPulseHistorySnapshot | undefined>;
};

export type SendPulseReferralReader = {
  getReferral(contactId: string): Promise<string | undefined>;
};

export type SendPulseHistoryClientOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

function record(value: unknown): JsonRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as JsonRecord;
}

function referralAdId(document: unknown): string | undefined {
  const root = record(document);
  if (root === undefined || !Array.isArray(root.data)) return undefined;
  if (root.success !== undefined && root.success !== true) return undefined;

  for (const messageValue of root.data) {
    const message = record(messageValue);
    const messageData = record(message?.data);
    const referral = record(messageData?.referral);
    const adId = referral?.ad_id;
    if (
      typeof adId === "string" &&
      /^[1-9]\d{0,19}$/.test(adId.trim())
    ) {
      return adId.trim();
    }
  }
  return undefined;
}

function isoDate(value: unknown): Date | undefined {
  if (typeof value !== "string") return undefined;
  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/i,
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

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  return new Date(timestamp);
}

function historyMessage(value: unknown): SendPulseHistoryMessage | undefined {
  const message = record(value);
  if (
    message === undefined ||
    typeof message.id !== "string" ||
    message.id.trim().length === 0
  ) {
    return undefined;
  }

  const occurredAt = isoDate(message.created_at);
  if (occurredAt === undefined) return undefined;
  const direction =
    message.direction === 1
      ? "inbound"
      : message.direction === 2
        ? "outbound"
        : undefined;
  if (direction === undefined) return undefined;

  const rawData = message.data;
  const data =
    rawData === undefined || rawData === null ? undefined : record(rawData);
  if (rawData !== undefined && rawData !== null && data === undefined) {
    return undefined;
  }

  const rawText = data?.text;
  if (
    rawText !== undefined &&
    rawText !== null &&
    typeof rawText !== "string"
  ) {
    return undefined;
  }

  const rawAttachments = data?.attachments;
  if (
    rawAttachments !== undefined &&
    rawAttachments !== null &&
    !Array.isArray(rawAttachments)
  ) {
    return undefined;
  }

  const rawProviderMessageId = data?.mid;
  const fallbackProviderMessageId = data?.message_id;
  const providerMessageId =
    typeof rawProviderMessageId === "string" &&
    rawProviderMessageId.trim().length > 0
      ? rawProviderMessageId
      : typeof fallbackProviderMessageId === "string" &&
          fallbackProviderMessageId.trim().length > 0
        ? fallbackProviderMessageId
        : undefined;

  return {
    id: message.id,
    ...(providerMessageId === undefined ? {} : { providerMessageId }),
    ...(rawText === undefined || rawText === null ? {} : { text: rawText }),
    occurredAt,
    direction,
    hasAttachments: Array.isArray(rawAttachments) && rawAttachments.length > 0,
  };
}

function hasNextPage(meta: JsonRecord): boolean {
  const indicators = [meta.next_page, meta.nextPage, meta.next];
  if (
    indicators.some((value) =>
      typeof value === "number"
        ? Number.isFinite(value) && value > 0
        : typeof value === "string"
          ? value.trim().length > 0
          : value === true || (typeof value === "object" && value !== null),
    )
  ) {
    return true;
  }
  return meta.has_next_page === true || meta.hasNextPage === true;
}

function totalExceedsReturned(meta: JsonRecord, returnedCount: number): boolean {
  const total = meta.total ?? meta.total_count ?? meta.totalCount;
  if (typeof total === "number") {
    return Number.isFinite(total) && total > returnedCount;
  }
  if (typeof total === "string" && total.trim().length > 0) {
    const parsed = Number(total);
    return Number.isFinite(parsed) && parsed > returnedCount;
  }
  return false;
}

function historySnapshot(document: unknown): SendPulseHistorySnapshot | undefined {
  const root = record(document);
  if (root?.success !== true || !Array.isArray(root.data)) return undefined;

  const messages: SendPulseHistoryMessage[] = [];
  for (const value of root.data) {
    const message = historyMessage(value);
    if (message === undefined) return undefined;
    messages.push(message);
  }

  const meta = record(root.meta);
  const complete =
    messages.length < 100 &&
    !(meta !== undefined &&
      (hasNextPage(meta) || totalExceedsReturned(meta, messages.length)));
  return { messages, complete };
}

export class SendPulseHistoryClient
  implements SendPulseReferralReader, SendPulseConversationReader
{
  private readonly bearerToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    bearerToken: string,
    options: SendPulseHistoryClientOptions = {},
  ) {
    this.bearerToken = bearerToken.trim();
    if (this.bearerToken.length === 0) {
      throw new Error("SendPulse bearer token is required");
    }
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 3_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("SendPulse history timeout must be positive");
    }
  }

  async getReferral(contactId: string): Promise<string | undefined> {
    const normalizedContactId = contactId.trim();
    if (normalizedContactId.length === 0) return undefined;

    const url = new URL("https://api.sendpulse.com/messenger/chats/messages");
    url.searchParams.set("contact_id", normalizedContactId);
    url.searchParams.set("size", "100");
    url.searchParams.set("order", "desc");

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.bearerToken}`,
          Accept: "application/json",
        },
        signal: controller.signal,
      });
      if (!response.ok) return undefined;

      const document = (await response.json()) as unknown;
      return referralAdId(document);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timeout);
    }
  }

  async getConversationHistory(
    contactId: string,
  ): Promise<SendPulseHistorySnapshot | undefined> {
    const normalizedContactId = contactId.trim();
    if (normalizedContactId.length === 0) return undefined;

    const url = new URL("https://api.sendpulse.com/messenger/chats/messages");
    url.searchParams.set("contact_id", normalizedContactId);
    url.searchParams.set("size", "100");
    url.searchParams.set("order", "desc");

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.bearerToken}`,
          Accept: "application/json",
        },
        signal: controller.signal,
      });
      if (!response.ok) return undefined;

      const document = (await response.json()) as unknown;
      return historySnapshot(document);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timeout);
    }
  }
}
