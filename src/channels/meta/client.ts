import type { SendPulseClient, SendTextInput } from "../sendpulse/client.js";

const MAX_TEXT_LENGTH = 2_000;
const THREAD_CONTROLLED_BY_OTHER_APP = 2_018_300;

export type MetaGraphClientConfig = {
  pageId: string;
  pageAccessToken: string;
  graphVersion: string;
};

type MetaGraphClientOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

type GraphResult = {
  status: number;
  ok: boolean;
  document: unknown;
};

function graphError(document: unknown): { code?: unknown; error_subcode?: unknown } | undefined {
  return (document as { error?: { code?: unknown; error_subcode?: unknown } } | null)?.error;
}

function errorCode(document: unknown): string {
  const code = graphError(document)?.code;
  return typeof code === "number" ? ` code ${code}` : "";
}

export class MetaGraphClient implements SendPulseClient {
  private readonly config: MetaGraphClientConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: MetaGraphClientConfig, options: MetaGraphClientOptions = {}) {
    const pageAccessToken = config.pageAccessToken.trim();
    if (pageAccessToken.length === 0) throw new Error("Meta page access token is required");
    this.config = { ...config, pageAccessToken };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async post(path: string, body: unknown): Promise<GraphResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(
        `https://graph.facebook.com/${this.config.graphVersion}/${this.config.pageId}/${path}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.config.pageAccessToken}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
      const document: unknown = await response.json().catch(() => null);
      return { status: response.status, ok: response.ok, document };
    } finally {
      clearTimeout(timeout);
    }
  }

  async sendText(input: SendTextInput): Promise<{ providerMessageId: string }> {
    const recipientId = input.recipientId.trim();
    const message = input.text.trim();
    if (recipientId.length === 0) throw new Error("Meta recipient ID is required");
    if (message.length === 0 || message.length > MAX_TEXT_LENGTH) {
      throw new Error(`Meta text must contain between 1 and ${MAX_TEXT_LENGTH} characters`);
    }

    const isCommentReply = recipientId.startsWith("comment:");
    const commentId = isCommentReply ? recipientId.slice("comment:".length).trim() : "";
    if (isCommentReply && commentId.length === 0) throw new Error("Meta comment ID is required");
    const recipient = isCommentReply ? { comment_id: commentId } : { id: recipientId };
    const payload = {
      recipient,
      messaging_type: "RESPONSE",
      message: { text: message },
    };
    let result = await this.post("messages", payload);

    // Conversația poate fi la altă aplicație: o preluăm o singură dată și retrimitem.
    if (
      !result.ok &&
      !isCommentReply &&
      graphError(result.document)?.error_subcode === THREAD_CONTROLLED_BY_OTHER_APP
    ) {
      const takeover = await this.post("take_thread_control", { recipient });
      if (!takeover.ok) {
        throw new Error(
          `Meta take control failed with HTTP ${takeover.status}${errorCode(takeover.document)}`,
        );
      }
      result = await this.post("messages", payload);
    }

    if (!result.ok) {
      // Numai statusul și codul: corpul răspunsului nu ajunge în jurnale.
      throw new Error(`Meta request failed with HTTP ${result.status}${errorCode(result.document)}`);
    }
    const messageId = (result.document as { message_id?: unknown } | null)?.message_id;
    if (typeof messageId !== "string" || messageId.trim().length === 0) {
      throw new Error("Meta response did not contain a message ID");
    }
    return { providerMessageId: messageId.trim() };
  }
}
