import { createHmac } from "node:crypto";

import Fastify from "fastify";
import { describe, expect, test, vi } from "vitest";

import { classifyMetaAttachmentPayload } from "../../src/channels/meta/attachmentContext.js";
import { mapInstagramWebhook } from "../../src/channels/instagram/webhook.js";
import type { InboundEvent, OutboundObservation } from "../../src/domain/types.js";
import { registerInstagramWebhook } from "../../src/http/routes/instagramWebhook.js";

const APP_ID = "instagram-app-1";
const BUSINESS_ID = "instagram-business-1";
const APP_SECRET = "instagram-app-secret-test";
const options = { appId: APP_ID, businessId: BUSINESS_ID };

function message(
  mid: string,
  fields: Record<string, unknown> = {},
  senderId = "ig-user-1",
  recipientId = BUSINESS_ID,
) {
  return {
    sender: { id: senderId },
    recipient: { id: recipientId },
    timestamp: 1_790_000_000_000,
    message: { mid, ...fields },
  };
}

function delivery(
  messaging: unknown[],
  id = BUSINESS_ID,
  object = "instagram",
) {
  return {
    object,
    entry: [{ id, time: 1_790_000_000_000, messaging }],
  };
}

function signature(body: string, secret = APP_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function appWith() {
  const ingestEvent = vi.fn<(input: InboundEvent) => Promise<"accepted" | "duplicate">>();
  ingestEvent.mockResolvedValue("accepted");
  const observeOutboundMessage = vi.fn<
    (input: OutboundObservation) => Promise<"own" | "manual">
  >();
  observeOutboundMessage.mockResolvedValue("manual");
  const auditRejected = vi.fn(async (_reason: string, _count: number) => undefined);
  const app = Fastify();
  registerInstagramWebhook(app, {
    ...options,
    appSecret: APP_SECRET,
    verifyToken: "instagram-verify-test",
    ingestEvent,
    observeOutboundMessage,
    auditRejected,
  });
  return { app, ingestEvent, observeOutboundMessage, auditRejected };
}

describe("Instagram webhook mapping", () => {
  test("maps a customer text with an Instagram-scoped identity", () => {
    const result = mapInstagramWebhook(
      delivery([message("ig-mid-1", { text: "Bună" })]),
      options,
    );

    expect(result).toMatchObject({ rejectedBusinessEntries: 0, events: [{
      provider: "meta",
      providerEventId: `${BUSINESS_ID}:instagram:ig-mid-1`,
      eventType: "message.inbound",
      payload: {
        botId: BUSINESS_ID,
        channel: "instagram",
        direction: "inbound",
        providerContactId: "ig-user-1",
        providerMessageId: "ig-mid-1",
        text: "Bună",
        hasAttachments: false,
      },
    }] });
  });

  test("keeps supported image metadata on an attachment-only inbound", () => {
    const attachment = {
      type: "image",
      payload: { url: "https://cdn.example/instagram-photo.jpg" },
    };
    const result = mapInstagramWebhook(
      delivery([message("ig-image-1", { attachments: [attachment] })]),
      options,
    );
    const event = result.events[0];

    expect(event).toMatchObject({
      provider: "meta",
      payload: {
        channel: "instagram",
        text: "[unsupported-attachment]",
        hasAttachments: true,
        attachments: [attachment],
      },
    });
    if (event === undefined || "kind" in event) return;
    expect(classifyMetaAttachmentPayload(event.payload)).toEqual({
      kind: "image",
      imageUrl: "https://cdn.example/instagram-photo.jpg",
    });
  });

  test("ignores an echo from the configured app", () => {
    expect(mapInstagramWebhook(
      delivery([message("ig-own-echo", {
        text: "Răspunsul AI",
        is_echo: true,
        app_id: APP_ID,
      }, BUSINESS_ID, "ig-user-1")]),
      options,
    ).events).toEqual([]);
  });

  test("turns an unknown outbound echo into an observation", () => {
    const result = mapInstagramWebhook(
      delivery([message("ig-manual-echo", {
        text: "Răspuns operator",
        is_echo: true,
        app_id: "other-app",
      }, BUSINESS_ID, "ig-user-1")]),
      options,
    );

    expect(result.events[0]).toMatchObject({
      kind: "outbound_observation",
      provider: "meta",
      botId: BUSINESS_ID,
      channel: "instagram",
      providerContactId: "ig-user-1",
      providerMessageId: "ig-manual-echo",
      text: "Răspuns operator",
    });
  });

  test("ignores deleted messages and empty text without attachments", () => {
    const result = mapInstagramWebhook(delivery([
      message("ig-deleted", { text: "șters", is_deleted: true }),
      message("ig-empty", { text: "  " }),
    ]), options);

    expect(result.events).toEqual([]);
  });

  test("handles multiple entries and counts unexpected business accounts", () => {
    const payload = {
      object: "instagram",
      entry: [
        { id: BUSINESS_ID, messaging: [message("ig-a", { text: "A" })] },
        { id: "unexpected-business", messaging: [message("ig-b", { text: "B" })] },
        { id: BUSINESS_ID, messaging: [message("ig-c", { text: "C" })] },
      ],
    };

    const result = mapInstagramWebhook(payload, options);

    expect(result.events).toHaveLength(2);
    expect(result.rejectedBusinessEntries).toBe(1);
  });

  test("a wrong object produces no events", () => {
    expect(mapInstagramWebhook(delivery([message("page-event", { text: "ignored" })], BUSINESS_ID, "page"), options))
      .toEqual({ events: [], rejectedBusinessEntries: 0 });
  });
});

describe("Instagram signed webhook route", () => {
  test("the verification handshake requires the configured token", async () => {
    const { app } = appWith();
    const ok = await app.inject({
      method: "GET",
      url: "/webhooks/instagram?hub.mode=subscribe&hub.verify_token=instagram-verify-test&hub.challenge=67890",
    });
    const bad = await app.inject({
      method: "GET",
      url: "/webhooks/instagram?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=67890",
    });

    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe("67890");
    expect(bad.statusCode).toBe(403);
    await app.close();
  });

  test("a valid signature ingests inbound messages and observes outbound echoes", async () => {
    const { app, ingestEvent, observeOutboundMessage } = appWith();
    const payload = JSON.stringify(delivery([
      message("ig-ingest", { text: "Bună" }),
      message("ig-observe", { text: "Răspuns operator", is_echo: true }, BUSINESS_ID, "ig-user-1"),
    ]));
    const response = await app.inject({
      method: "POST",
      url: "/webhooks/instagram",
      payload,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signature(payload),
      },
    });

    expect(response.statusCode).toBe(200);
    expect(ingestEvent).toHaveBeenCalledTimes(1);
    expect(observeOutboundMessage).toHaveBeenCalledTimes(1);
    await app.close();
  });

  test("invalid signatures are refused before ingestion", async () => {
    const { app, ingestEvent, auditRejected } = appWith();
    const payload = JSON.stringify(delivery([message("ig-invalid-signature", { text: "secret" })]));
    const response = await app.inject({
      method: "POST",
      url: "/webhooks/instagram",
      payload,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signature(payload, "wrong-secret"),
      },
    });

    expect(response.statusCode).toBe(401);
    expect(ingestEvent).not.toHaveBeenCalled();
    expect(auditRejected).toHaveBeenCalledWith("invalid_signature", 1);
    await app.close();
  });

  test("signed malformed JSON is refused without ingestion", async () => {
    const { app, ingestEvent, auditRejected } = appWith();
    const payload = "{malformed";
    const response = await app.inject({
      method: "POST",
      url: "/webhooks/instagram",
      payload,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signature(payload),
      },
    });

    expect(response.statusCode).toBe(400);
    expect(ingestEvent).not.toHaveBeenCalled();
    expect(auditRejected).toHaveBeenCalledWith("malformed_payload", 1);
    await app.close();
  });

  test("wrong object and unexpected business entries never ingest", async () => {
    const { app, ingestEvent, auditRejected } = appWith();
    const payload = JSON.stringify(delivery([
      message("wrong-object", { text: "must not ingest" }),
    ], BUSINESS_ID, "page"));
    const response = await app.inject({
      method: "POST",
      url: "/webhooks/instagram",
      payload,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signature(payload),
      },
    });
    expect(response.statusCode).toBe(200);
    expect(ingestEvent).not.toHaveBeenCalled();
    expect(auditRejected).toHaveBeenCalledWith("object_mismatch", 1);

    const unexpected = JSON.stringify(delivery([
      message("unexpected-account", { text: "private customer payload phrase" }),
    ], "unexpected-private-business-id"));
    const rejected = await app.inject({
      method: "POST",
      url: "/webhooks/instagram",
      payload: unexpected,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signature(unexpected),
      },
    });

    expect(rejected.statusCode).toBe(200);
    expect(ingestEvent).not.toHaveBeenCalled();
    expect(auditRejected).toHaveBeenLastCalledWith("unexpected_business_account", 1);
    const auditText = JSON.stringify(auditRejected.mock.calls);
    expect(auditText).not.toContain("private customer payload phrase");
    expect(auditText).not.toContain("unexpected-private-business-id");
    await app.close();
  });
});
