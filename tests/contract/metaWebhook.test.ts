import { createHmac } from "node:crypto";

import Fastify from "fastify";
import { describe, expect, test, vi } from "vitest";

import { mapMetaWebhook } from "../../src/channels/meta/webhook.js";
import { MetaGraphClient } from "../../src/channels/meta/client.js";
import type {
  InboundEvent,
  OutboundObservation,
} from "../../src/domain/types.js";
import { registerMetaWebhook } from "../../src/http/routes/metaWebhook.js";

const PAGE_ID = "111";
const APP_ID = "222";
const APP_SECRET = "app-secret-test";
const options = { pageId: PAGE_ID, appId: APP_ID };

function entry(item: unknown, key: "messaging" | "standby" = "messaging", id = PAGE_ID) {
  return { object: "page", entry: [{ id, time: 1_790_000_000_000, [key]: [item] }] };
}

function feed(value: Record<string, unknown>, id = PAGE_ID) {
  return { object: "page", entry: [{ id, time: 1_790_000_000, changes: [{ field: "feed", value }] }] };
}

const inbound = {
  sender: { id: "psid-1" },
  recipient: { id: PAGE_ID },
  timestamp: 1_790_000_000_000,
  message: {
    mid: "m_1",
    text: "Bună",
    referral: { ad_id: "ad-9", source: "ADS" },
  },
};

const echo = (appId: number | undefined) => ({
  sender: { id: PAGE_ID },
  recipient: { id: "psid-1" },
  timestamp: 1_790_000_001_000,
  message: {
    mid: "m_2",
    text: "Răspuns operator",
    is_echo: true,
    ...(appId === undefined ? {} : { app_id: appId }),
  },
});

function signature(body: string, secret = APP_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function appWith() {
  const ingestEvent = vi.fn<(input: InboundEvent) => Promise<"accepted" | "duplicate">>();
  ingestEvent.mockResolvedValue("accepted");
  const observeOutbound = vi.fn<(input: OutboundObservation) => Promise<"own" | "manual">>();
  observeOutbound.mockResolvedValue("manual");
  const auditRejected = vi.fn(async () => undefined);
  const app = Fastify();
  registerMetaWebhook(app, {
    ...options,
    appSecret: APP_SECRET,
    verifyToken: "verify-test",
    ingestEvent,
    observeOutbound,
    auditRejected,
  });
  return { app, ingestEvent, observeOutbound, auditRejected };
}

describe("Meta webhook mapping", () => {
  test("maps a customer message with the ad referral", () => {
    const [event] = mapMetaWebhook(entry(inbound), options);
    expect(event).toMatchObject({
      provider: "meta",
      providerEventId: "111:messenger:m_1",
      eventType: "message.inbound",
      payload: {
        channel: "messenger",
        providerContactId: "psid-1",
        providerMessageId: "m_1",
        text: "Bună",
        hasAttachments: false,
        referral: { ad_id: "ad-9", source: "ADS" },
      },
    });
  });

  test("an operator reply from Meta Suite becomes an outbound observation", () => {
    const [event] = mapMetaWebhook(entry(echo(undefined)), options);
    expect(event).toMatchObject({
      kind: "outbound_observation",
      provider: "meta",
      providerContactId: "psid-1",
      providerMessageId: "m_2",
      text: "Răspuns operator",
    });
  });

  test("an echo from another app also counts as a human/other sender", () => {
    expect(mapMetaWebhook(entry(echo(999)), options)).toHaveLength(1);
  });

  test("the echo of our own app is ignored", () => {
    expect(mapMetaWebhook(entry(echo(222)), options)).toEqual([]);
  });

  test("standby events are read too, so operator replies stay visible", () => {
    expect(mapMetaWebhook(entry(echo(undefined), "standby"), options)).toHaveLength(1);
  });

  test("attachments keep the existing marker and flag", () => {
    const [event] = mapMetaWebhook(
      entry({
        ...inbound,
        message: { mid: "m_3", attachments: [{ type: "image" }] },
      }),
      options,
    );
    expect(event).toMatchObject({
      payload: { text: "[unsupported-attachment]", hasAttachments: true },
    });
  });

  test("delivery and read receipts and other pages produce nothing", () => {
    expect(
      mapMetaWebhook(entry({ sender: { id: "x" }, recipient: { id: PAGE_ID }, timestamp: 1, read: { watermark: 1 } }), options),
    ).toEqual([]);
    expect(mapMetaWebhook(entry(inbound, "messaging", "333"), options)).toEqual([]);
  });

  test("a non-page object produces nothing", () => {
    expect(mapMetaWebhook({ object: "instagram", entry: [] }, options)).toEqual([]);
  });

  test("maps a new customer comment as a private-message trigger", () => {
    const [event] = mapMetaWebhook(feed({
      item: "comment",
      verb: "add",
      comment_id: "comment-7",
      post_id: "post-9",
      sender_id: "customer-3",
      message: "Cât costă?",
      created_time: 1_790_000_010,
    }), options);

    expect(event).toMatchObject({
      provider: "meta",
      providerEventId: "111:feed:comment-7:add",
      eventType: "message.inbound",
      payload: {
        channel: "facebook_comment",
        providerContactId: "comment:comment-7",
        providerMessageId: "comment-7",
        text: "Cât costă?",
        hasAttachments: false,
        referral: { source: "COMMENT", post_id: "post-9" },
        commentContext: { commentId: "comment-7", postId: "post-9" },
      },
    });
  });

  test.each([
    ["comment edit", { item: "comment", verb: "edited", comment_id: "c1", post_id: "p1", sender_id: "u1", message: "Preț?" }],
    ["comment removal", { item: "comment", verb: "remove", comment_id: "c1", post_id: "p1", sender_id: "u1", message: "Preț?" }],
    ["page comment", { item: "comment", verb: "add", comment_id: "c1", post_id: "p1", sender_id: PAGE_ID, message: "Răspuns" }],
    ["reaction", { item: "reaction", verb: "add", post_id: "p1", sender_id: "u1" }],
  ])("ignores %s feed events", (_name, value) => {
    expect(mapMetaWebhook(feed(value), options)).toEqual([]);
  });
});

describe("Meta webhook route", () => {
  test("the verification handshake needs the right token", async () => {
    const { app } = appWith();
    const ok = await app.inject({
      method: "GET",
      url: "/webhooks/meta?hub.mode=subscribe&hub.verify_token=verify-test&hub.challenge=12345",
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe("12345");
    const bad = await app.inject({
      method: "GET",
      url: "/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345",
    });
    expect(bad.statusCode).toBe(403);
  });

  test("a wrong or missing signature is refused and nothing is stored", async () => {
    const { app, ingestEvent, auditRejected } = appWith();
    const payload = JSON.stringify(entry(inbound));
    for (const headers of [
      { "content-type": "application/json" },
      {
        "content-type": "application/json",
        "x-hub-signature-256": signature(payload, "other-secret"),
      },
    ]) {
      const response = await app.inject({ method: "POST", url: "/webhooks/meta", payload, headers });
      expect(response.statusCode).toBe(401);
    }
    expect(ingestEvent).not.toHaveBeenCalled();
    expect(auditRejected).toHaveBeenCalledTimes(2);
  });

  test("a signed message is stored and an operator echo takes over", async () => {
    const { app, ingestEvent, observeOutbound } = appWith();
    const payload = JSON.stringify({
      object: "page",
      entry: [{ id: PAGE_ID, time: 1, messaging: [inbound, echo(undefined)] }],
    });
    const response = await app.inject({
      method: "POST",
      url: "/webhooks/meta",
      payload,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signature(payload),
      },
    });
    expect(response.statusCode).toBe(200);
    expect(ingestEvent).toHaveBeenCalledTimes(1);
    expect(observeOutbound).toHaveBeenCalledTimes(1);
  });

  test("a signed malformed body is refused without storing", async () => {
    const { app, ingestEvent } = appWith();
    const payload = "{rupt";
    const response = await app.inject({
      method: "POST",
      url: "/webhooks/meta",
      payload,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signature(payload),
      },
    });
    expect(response.statusCode).toBe(400);
    expect(ingestEvent).not.toHaveBeenCalled();
  });
});

describe("Meta Graph client", () => {
  function clientWith(response: Response) {
    const fetchImpl = vi.fn<typeof fetch>(async () => response);
    return {
      fetchImpl,
      client: new MetaGraphClient(
        { pageId: PAGE_ID, pageAccessToken: "page-token", graphVersion: "v26.0" },
        { fetchImpl },
      ),
    };
  }

  test("sends a text as a response and returns the message id", async () => {
    const { client, fetchImpl } = clientWith(
      new Response(JSON.stringify({ recipient_id: "psid-1", message_id: "m_9" })),
    );
    await expect(
      client.sendText({ recipientId: "psid-1", text: "Salut", effectKey: "k" }),
    ).resolves.toEqual({ providerMessageId: "m_9" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://graph.facebook.com/v26.0/111/messages");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer page-token");
    expect(JSON.parse(String(init?.body))).toEqual({
      recipient: { id: "psid-1" },
      messaging_type: "RESPONSE",
      message: { text: "Salut" },
    });
  });

  test("sends an approved comment reply privately, never to the public comments endpoint", async () => {
    const { client, fetchImpl } = clientWith(
      new Response(JSON.stringify({ recipient_id: "psid-9", message_id: "m_private" })),
    );

    await expect(
      client.sendText({ recipientId: "comment:comment-7", text: "V-am scris în privat.", effectKey: "k" }),
    ).resolves.toEqual({ providerMessageId: "m_private" });

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://graph.facebook.com/v26.0/111/messages");
    expect(String(url)).not.toContain("/comments");
    expect(JSON.parse(String(init?.body))).toEqual({
      recipient: { comment_id: "comment-7" },
      messaging_type: "RESPONSE",
      message: { text: "V-am scris în privat." },
    });
  });

  test("a Meta error never exposes the token or the response body", async () => {
    const { client } = clientWith(
      new Response(JSON.stringify({ error: { code: 10, message: "secret detail" } }), { status: 400 }),
    );
    await expect(
      client.sendText({ recipientId: "psid-1", text: "Salut", effectKey: "k" }),
    ).rejects.toThrow("Meta request failed with HTTP 400 code 10");
  });

  function sequence(...responses: Response[]) {
    const fetchImpl = vi.fn<typeof fetch>(async () => responses.shift()!);
    return {
      fetchImpl,
      client: new MetaGraphClient(
        { pageId: PAGE_ID, pageAccessToken: "page-token", graphVersion: "v26.0" },
        { fetchImpl },
      ),
    };
  }
  const controlledByOtherApp = () =>
    new Response(JSON.stringify({ error: { code: 10, error_subcode: 2018300 } }), { status: 400 });

  test("takes control of the thread once and resends when another app controls it", async () => {
    const { client, fetchImpl } = sequence(
      controlledByOtherApp(),
      new Response(JSON.stringify({ success: true })),
      new Response(JSON.stringify({ message_id: "m_10" })),
    );
    await expect(
      client.sendText({ recipientId: "psid-1", text: "Salut", effectKey: "k" }),
    ).resolves.toEqual({ providerMessageId: "m_10" });
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      "https://graph.facebook.com/v26.0/111/messages",
      "https://graph.facebook.com/v26.0/111/take_thread_control",
      "https://graph.facebook.com/v26.0/111/messages",
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body))).toEqual({
      recipient: { id: "psid-1" },
    });
  });

  test("stops after one takeover attempt so a message cannot loop or duplicate", async () => {
    const { client, fetchImpl } = sequence(
      controlledByOtherApp(),
      new Response(JSON.stringify({ success: true })),
      controlledByOtherApp(),
    );
    await expect(
      client.sendText({ recipientId: "psid-1", text: "Salut", effectKey: "k" }),
    ).rejects.toThrow("code 10");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  test("a refused takeover fails without a second send", async () => {
    const { client, fetchImpl } = sequence(
      controlledByOtherApp(),
      new Response(JSON.stringify({ error: { code: 200 } }), { status: 403 }),
    );
    await expect(
      client.sendText({ recipientId: "psid-1", text: "Salut", effectKey: "k" }),
    ).rejects.toThrow("Meta take control failed with HTTP 403 code 200");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test("an empty or oversized text is refused before sending", async () => {
    const { client, fetchImpl } = clientWith(new Response("{}"));
    await expect(
      client.sendText({ recipientId: "psid-1", text: "x".repeat(2001), effectKey: "k" }),
    ).rejects.toThrow(/2000/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
