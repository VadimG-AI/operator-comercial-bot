import type { SendPulseClient, SendTextInput } from "../sendpulse/client.js";

const MAX_INSTAGRAM_TEXT_BYTES = 1_000;

export type InstagramGraphClientConfig = {
  pageId: string;
  pageAccessToken: string;
  graphVersion: string;
};

type InstagramGraphClientOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function providerErrorCode(document: unknown): number | undefined {
  if (!isRecord(document) || !isRecord(document.error)) return undefined;
  const code = document.error.code;
  return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}

function providerMessageId(document: unknown): string | undefined {
  if (!isRecord(document)) return undefined;
  const messageId = document.message_id;
  return typeof messageId === "string" && messageId.trim().length > 0
    ? messageId.trim()
    : undefined;
}

class InstagramGraphRequestError extends Error {}

export class InstagramGraphClient implements SendPulseClient {
  private readonly config: InstagramGraphClientConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: InstagramGraphClientConfig, options: InstagramGraphClientOptions = {}) {
    const pageAccessToken = config.pageAccessToken.trim();
    if (pageAccessToken.length === 0) {
      throw new Error("Instagram page access token is required");
    }
    this.config = { ...config, pageAccessToken };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  async sendText(input: SendTextInput): Promise<{ providerMessageId: string }> {
    const recipientId = input.recipientId.trim();
    const message = input.text.trim();
    if (recipientId.length === 0) throw new Error("Instagram recipient ID is required");
    if (
      message.length === 0 ||
      new TextEncoder().encode(message).byteLength > MAX_INSTAGRAM_TEXT_BYTES
    ) {
      throw new Error(
        `Instagram text must contain between 1 and ${MAX_INSTAGRAM_TEXT_BYTES} UTF-8 bytes`,
      );
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(
        `https://graph.facebook.com/${this.config.graphVersion}/${this.config.pageId}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.config.pageAccessToken}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            recipient: { id: recipientId },
            messaging_type: "RESPONSE",
            message: { text: message },
          }),
          signal: controller.signal,
        },
      );
      const document: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const code = providerErrorCode(document);
        throw new InstagramGraphRequestError(
          `Instagram request failed with HTTP ${response.status}${code === undefined ? "" : ` code ${code}`}`,
        );
      }

      const messageId = providerMessageId(document);
      if (messageId === undefined) {
        throw new InstagramGraphRequestError(
          "Instagram response did not contain a message receipt",
        );
      }
      return { providerMessageId: messageId };
    } catch (error) {
      if (controller.signal.aborted) throw new Error("Instagram request timed out");
      if (error instanceof InstagramGraphRequestError) throw error;
      throw new Error("Instagram request failed");
    } finally {
      clearTimeout(timeout);
    }
  }
}
