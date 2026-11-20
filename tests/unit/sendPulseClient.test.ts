import { describe, expect, test, vi } from "vitest";

import { SendPulseApiClient } from "../../src/channels/sendpulse/client.js";

describe("SendPulse API client", () => {
  test("allows a valid receipt arriving after the old five-second deadline", async () => {
    vi.useFakeTimers();
    try {
      const client = new SendPulseApiClient("test-token", {
        fetchImpl: async (_input, init) => new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response(JSON.stringify({
            success: true, data: { id: "delayed-receipt" },
          }))), 6_000);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("Request aborted", "AbortError"));
          }, { once: true });
        }),
      });
      const checked = expect(client.sendText({
        recipientId: "synthetic-contact", text: "Salut", effectKey: "synthetic-delayed",
      })).resolves.toEqual({ providerMessageId: "delayed-receipt" });
      await Promise.all([checked, vi.advanceTimersByTimeAsync(6_000)]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("sends one Facebook Messenger text message and returns the provider receipt", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      success: true,
      data: { data: { message_id: "fb-message-1" } },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new SendPulseApiClient("test-token", { fetchImpl });

    await expect(client.sendText({
      recipientId: "contact-1",
      text: "Bună!",
      effectKey: "reply-1",
    })).resolves.toEqual({ providerMessageId: "fb-message-1" });

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.sendpulse.com/messenger/contacts/sendText",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer test-token" }),
        body: JSON.stringify({
          contact_id: "contact-1",
          message_type: "RESPONSE",
          text: "Bună!",
        }),
      }),
    );
  });

  test("rejects an unsuccessful or receipt-less provider response", async () => {
    const fetchImpl = vi.fn(async () => new Response(
      JSON.stringify({ success: false }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    const client = new SendPulseApiClient("test-token", { fetchImpl });

    await expect(client.sendText({
      recipientId: "contact-1",
      text: "Bună!",
      effectKey: "reply-1",
    })).rejects.toThrow("SendPulse response did not contain a message receipt");
  });

  test("accepts the SendPulse message id when Messenger omits its nested receipt", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      success: true,
      data: {
        id: "sendpulse-message-1",
        data: {},
      },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new SendPulseApiClient("test-token", { fetchImpl });

    await expect(client.sendText({
      recipientId: "contact-1",
      text: "Bună!",
      effectKey: "reply-1",
    })).resolves.toEqual({ providerMessageId: "sendpulse-message-1" });
  });
});
