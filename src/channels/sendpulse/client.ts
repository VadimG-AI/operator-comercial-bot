export type SendTextInput = {
  recipientId: string;
  text: string;
  effectKey: string;
};

export type SendPulseClient = {
  sendText(input: SendTextInput): Promise<{ providerMessageId: string }>;
};

type SendPulseApiClientOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

function providerMessageId(document: unknown): string | undefined {
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return undefined;
  }
  const root = document as Record<string, unknown>;
  if (
    root.success !== true ||
    typeof root.data !== "object" ||
    root.data === null ||
    Array.isArray(root.data)
  ) {
    return undefined;
  }
  const responseData = root.data as Record<string, unknown>;
  const data = responseData.data;
  const messageId =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>).message_id
      : undefined;
  if (typeof messageId === "string" && messageId.trim().length > 0) {
    return messageId.trim();
  }
  const sendPulseMessageId = responseData.id;
  if (
    typeof sendPulseMessageId === "string" &&
    sendPulseMessageId.trim().length > 0
  ) {
    return sendPulseMessageId.trim();
  }
  return undefined;
}

export class SendPulseApiClient implements SendPulseClient {
  private readonly bearerToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(bearerToken: string, options: SendPulseApiClientOptions = {}) {
    this.bearerToken = bearerToken.trim();
    if (this.bearerToken.length === 0) throw new Error("SendPulse bearer token is required");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  async sendText(input: SendTextInput): Promise<{ providerMessageId: string }> {
    const recipientId = input.recipientId.trim();
    const message = input.text.trim();
    if (recipientId.length === 0) throw new Error("SendPulse contact ID is required");
    if (message.length === 0 || message.length > 512) {
      throw new Error("SendPulse text must contain between 1 and 512 characters");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(
        "https://api.sendpulse.com/messenger/contacts/sendText",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.bearerToken}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contact_id: recipientId,
            message_type: "RESPONSE",
            text: message,
          }),
          signal: controller.signal,
        },
      );
      if (!response.ok) throw new Error(`SendPulse request failed with HTTP ${response.status}`);
      const receipt = providerMessageId(await response.json());
      if (receipt === undefined) {
        throw new Error("SendPulse response did not contain a message receipt");
      }
      return { providerMessageId: receipt };
    } finally {
      clearTimeout(timeout);
    }
  }
}
