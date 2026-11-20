import { afterEach, describe, expect, test, vi } from "vitest";

import { InstagramGraphClient } from "../../src/channels/instagram/client.js";

const config = {
  pageId: "page-456",
  pageAccessToken: " page-token-secret ",
  graphVersion: "v26.0",
};

const input = {
  recipientId: "  igsid-123  ",
  text: "  Salut, Instagram!  ",
  effectKey: "effect-1",
};

function jsonResponse(document: unknown, status = 200): Response {
  return new Response(JSON.stringify(document), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("InstagramGraphClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("posts trimmed text to the Page messages endpoint using the IGSID and RESPONSE type", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ message_id: "instagram-message-1" }));
    const client = new InstagramGraphClient(config, { fetchImpl });

    await expect(client.sendText(input)).resolves.toEqual({
      providerMessageId: "instagram-message-1",
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(
      "https://graph.facebook.com/v26.0/page-456/messages",
    );
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer page-token-secret",
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      recipient: { id: "igsid-123" },
      messaging_type: "RESPONSE",
      message: { text: "Salut, Instagram!" },
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  test("aborts a request at the configured timeout and reports no fetch error details", async () => {
    vi.useFakeTimers();
    const signalRef: { current: AbortSignal | null } = { current: null };
    const fetchImpl = vi.fn<typeof fetch>((_url, init) => {
      const signal = init?.signal ?? null;
      signalRef.current = signal;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("private request details", "AbortError")),
          { once: true },
        );
      });
    });
    const client = new InstagramGraphClient(config, { fetchImpl, timeoutMs: 25 });

    const pending = client.sendText(input);
    const timeoutAssertion = expect(pending).rejects.toThrow("Instagram request timed out");
    await vi.advanceTimersByTimeAsync(25);

    expect(signalRef.current?.aborted).toBe(true);
    await timeoutAssertion;
  });

  test("rejects a blank recipient before making a request", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new InstagramGraphClient(config, { fetchImpl });

    await expect(client.sendText({ ...input, recipientId: "  " })).rejects.toThrow(
      "Instagram recipient ID is required",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("rejects blank text and text above the 1000-byte UTF-8 provider limit", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new InstagramGraphClient(config, { fetchImpl });

    await expect(client.sendText({ ...input, text: "  " })).rejects.toThrow(
      "Instagram text must contain between 1 and 1000 UTF-8 bytes",
    );
    await expect(client.sendText({ ...input, text: "ă".repeat(501) })).rejects.toThrow(
      "Instagram text must contain between 1 and 1000 UTF-8 bytes",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("accepts a text exactly at the 1000-byte UTF-8 provider limit", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ message_id: "instagram-message-2" }));
    const client = new InstagramGraphClient(config, { fetchImpl });

    await expect(client.sendText({ ...input, text: "ă".repeat(500) })).resolves.toEqual({
      providerMessageId: "instagram-message-2",
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)).message.text).toBe(
      "ă".repeat(500),
    );
  });

  test("reports only the HTTP status when the provider response has no numeric code", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse({ error: { code: "bad-code", message: "private response body" } }, 502),
      );
    const client = new InstagramGraphClient(config, { fetchImpl });

    await expect(client.sendText(input)).rejects.toThrow(
      "Instagram request failed with HTTP 502",
    );
  });

  test("reports a numeric provider code without leaking the body, token, text, or recipient", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse(
          {
            error: {
              code: 190,
              message: "private response body page-token-secret Salut, Instagram! igsid-123",
            },
          },
          400,
        ),
      );
    const client = new InstagramGraphClient(config, { fetchImpl });

    let message = "";
    try {
      await client.sendText(input);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toBe("Instagram request failed with HTTP 400 code 190");
    expect(message).not.toContain("private response body");
    expect(message).not.toContain("page-token-secret");
    expect(message).not.toContain("Salut, Instagram!");
    expect(message).not.toContain("igsid-123");
  });

  test("does not report success when the response has no message receipt", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ recipient_id: "private-recipient" }));
    const client = new InstagramGraphClient(config, { fetchImpl });

    await expect(client.sendText(input)).rejects.toThrow(
      "Instagram response did not contain a message receipt",
    );
  });
});
