import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import Fastify from "fastify";
import { describe, expect, test, vi } from "vitest";

import { mapSendPulseEvent } from "../../src/channels/sendpulse/mapEvent.js";
import { parseSendPulseEvent } from "../../src/channels/sendpulse/schemas.js";
import type {
  InboundEvent,
  OutboundObservation,
} from "../../src/domain/types.js";
import { registerSendPulseWebhook } from "../../src/http/routes/sendpulseWebhook.js";

async function fixture(name: string): Promise<Array<Record<string, unknown>>> {
  return JSON.parse(
    await readFile(resolve(process.cwd(), "fixtures", "sendpulse", name), "utf8"),
  ) as Array<Record<string, unknown>>;
}

function routeDeps() {
  const ingestEvent = vi.fn<
    (input: InboundEvent) => Promise<"accepted" | "duplicate">
  >();
  ingestEvent.mockResolvedValue("accepted");
  const observeOutbound = vi.fn<
    (input: OutboundObservation) => Promise<"own" | "manual">
  >();
  observeOutbound.mockResolvedValue("manual");

  return {
    endpointToken: "endpoint-secret-test",
    allowedBotIds: new Set(["bot-instagram-demo", "bot-messenger-demo"]),
    ingestEvent,
    observeOutbound,
    auditRejected: vi.fn(async () => undefined),
  };
}

describe("SendPulse webhook contract", () => {
  test("accepts_every_authorized_event_in_a_batch_without_sharing_raw_contacts", async () => {
    const deps = routeDeps();
    const app = Fastify();
    registerSendPulseWebhook(app, deps);
    const payload = [...await fixture("incoming-instagram.json"), ...await fixture("incoming-messenger.json")];

    const response = await app.inject({ method: "POST", url: "/webhooks/sendpulse/endpoint-secret-test", payload });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ status: "accepted", events: 2 });
    expect(deps.ingestEvent.mock.calls.map(([event]) => event.providerEventId)).toEqual([
      "bot-instagram-demo:instagram:ig-mid-001", "bot-messenger-demo:messenger:fb-mid-001",
    ]);
    for (const [event] of deps.ingestEvent.mock.calls) {
      expect((event.payload as { raw: unknown[] }).raw).toHaveLength(1);
    }
    expect(deps.auditRejected).not.toHaveBeenCalled();
    await app.close();
  });

  test("handles_inbound_outbound_and_comment_events_in_one_batch", async () => {
    const deps = routeDeps();
    const app = Fastify();
    registerSendPulseWebhook(app, deps);
    const payload = [...await fixture("incoming-messenger.json"), ...await fixture("outbound-manual.json"), ...await fixture("facebook-comment-action.json")];
    const response = await app.inject({ method: "POST", url: "/webhooks/sendpulse/endpoint-secret-test", payload });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ status: "accepted", events: 3 });
    expect(deps.ingestEvent).toHaveBeenCalledOnce();
    expect(deps.observeOutbound).toHaveBeenCalledOnce();
    await app.close();
  });

  test("acknowledges_an_all_duplicate_batch_without_creating_work", async () => {
    const deps = routeDeps();
    deps.ingestEvent.mockResolvedValue("duplicate");
    const app = Fastify();
    registerSendPulseWebhook(app, deps);
    const payload = [...await fixture("incoming-messenger.json"), ...await fixture("facebook-comment-action.json")];
    const response = await app.inject({ method: "POST", url: "/webhooks/sendpulse/endpoint-secret-test", payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "duplicate", events: 2 });
    expect(deps.ingestEvent).toHaveBeenCalledOnce();
    expect(deps.observeOutbound).not.toHaveBeenCalled();
    await app.close();
  });

  test("rejects_an_unknown_bot_anywhere_in_the_batch_before_any_ingestion", async () => {
    const deps = routeDeps();
    const app = Fastify();
    registerSendPulseWebhook(app, deps);
    const payload = [...await fixture("incoming-instagram.json"), ...await fixture("incoming-messenger.json")];
    (payload[1]!.bot as { id: string }).id = "unapproved-bot";
    const response = await app.inject({ method: "POST", url: "/webhooks/sendpulse/endpoint-secret-test", payload });
    expect(response.statusCode).toBe(403);
    expect(deps.auditRejected).toHaveBeenCalledWith("unknown_bot", payload);
    expect(deps.ingestEvent).not.toHaveBeenCalled();
    expect(deps.observeOutbound).not.toHaveBeenCalled();
    await app.close();
  });

  test("rejects_a_malformed_later_event_before_partial_batch_processing", async () => {
    const deps = routeDeps();
    const app = Fastify();
    registerSendPulseWebhook(app, deps);
    const payload = [...await fixture("incoming-instagram.json"), { unexpected: true }];
    const response = await app.inject({ method: "POST", url: "/webhooks/sendpulse/endpoint-secret-test", payload });
    expect(response.statusCode).toBe(400);
    expect(deps.auditRejected).toHaveBeenCalledWith("malformed_payload", payload);
    expect(deps.ingestEvent).not.toHaveBeenCalled();
    expect(deps.observeOutbound).not.toHaveBeenCalled();
    await app.close();
  });

  test("maps_instagram_incoming_message_to_exact_stable_key", async () => {
    const event = parseSendPulseEvent(await fixture("incoming-instagram.json"));
    const mapped = mapSendPulseEvent(event);

    expect(mapped).toMatchObject({
      provider: "sendpulse",
      providerEventId: "bot-instagram-demo:instagram:ig-mid-001",
      eventType: "message.inbound",
      occurredAt: new Date("2026-10-18T12:00:00.000Z"),
      payload: {
        channel: "instagram",
        direction: "inbound",
        providerContactId: "contact-instagram-demo",
        providerMessageId: "ig-mid-001",
        text: "Bună, care este prețul setului?",
        botId: "bot-instagram-demo",
        pageId: "ig-business-demo",
        referral: { source: "ADS", ad_id: "ad-demo-001" },
        hasAttachments: false,
      },
    });
  });

  test("uses_message_mid_when_message_id_aliases_are_missing", async () => {
    const payload = (await fixture("incoming-instagram.json")) as unknown as Array<{
      info: {
        message: {
          channel_data: {
            message_id?: string;
            message: { id?: string; mid?: string };
          };
        };
      };
    }>;
    const channelData = payload[0]!.info.message.channel_data;
    delete channelData.message_id;
    delete channelData.message.id;
    channelData.message.mid = "ig-mid-alias-001";

    expect(parseSendPulseEvent(payload).providerMessageId).toBe("ig-mid-alias-001");
  });

  test("accepts_media_only_message_with_fixed_marker_and_attachment_flag", async () => {
    const payload = (await fixture("incoming-instagram.json")) as unknown as Array<{
      info: {
        message: {
          channel_data: {
            message: {
              text?: string | { body: string } | null;
              attachments?: unknown[] | null;
            };
          };
        };
      };
    }>;
    payload[0]!.info.message.channel_data.message.text = null;
    payload[0]!.info.message.channel_data.message.attachments = [
      { type: "image", url: "https://private.example/image" },
    ];

    const event = parseSendPulseEvent(payload);
    expect(event).toMatchObject({
      text: "[unsupported-attachment]",
      hasAttachments: true,
    });
    expect(mapSendPulseEvent(event)).toMatchObject({
      payload: { hasAttachments: true, text: "[unsupported-attachment]" },
    });
  });

  test("accepts_incoming_empty_text_with_attachment_using_fixed_marker", async () => {
    const payload = (await fixture("incoming-instagram.json")) as unknown as Array<{
      info: {
        message: {
          channel_data: {
            message: {
              text?: string | { body: string } | null;
              attachments?: unknown[] | null;
            };
          };
        };
      };
    }>;
    payload[0]!.info.message.channel_data.message.text = "";
    payload[0]!.info.message.channel_data.message.attachments = [
      { type: "image" },
    ];

    expect(parseSendPulseEvent(payload)).toMatchObject({
      direction: "inbound",
      text: "[unsupported-attachment]",
      hasAttachments: true,
    });
  });

  test("accepts_outgoing_empty_text_with_attachment_using_fixed_marker", async () => {
    const payload = (await fixture("outbound-manual.json")) as unknown as Array<{
      info: {
        message: {
          channel_data: {
            message: {
              text?: string | { body: string } | null;
              attachments?: unknown[] | null;
            };
          };
        };
      };
    }>;
    payload[0]!.info.message.channel_data.message.text = "";
    payload[0]!.info.message.channel_data.message.attachments = [
      { type: "image" },
    ];

    expect(parseSendPulseEvent(payload)).toMatchObject({
      direction: "outbound",
      text: "[unsupported-attachment]",
      hasAttachments: true,
    });
  });

  test("treats_whitespace_text_as_absent_before_direction_specific_fallback", async () => {
    const incoming = (await fixture("incoming-messenger.json")) as unknown as Array<{
      contact: { last_message?: string };
      info: {
        message: {
          channel_data: {
            message: { text?: string | { body: string } | null };
          };
        };
      };
    }>;
    incoming[0]!.contact.last_message = "fallback de intrare";
    incoming[0]!.info.message.channel_data.message.text = "   ";

    const outgoing = (await fixture("outbound-manual.json")) as unknown as Array<{
      contact: { last_message?: string };
      info: {
        message: {
          channel_data: {
            message: { text?: string | { body: string } | null };
          };
        };
      };
    }>;
    outgoing[0]!.contact.last_message = "textul anterior al clientului";
    outgoing[0]!.info.message.channel_data.message.text = "   ";

    expect(parseSendPulseEvent(incoming).text).toBe("fallback de intrare");
    expect(() => parseSendPulseEvent(outgoing)).toThrow(
      "SendPulse message event is missing text",
    );
  });

  test("rejects_outgoing_message_without_text_or_attachments_despite_contact_fallback", async () => {
    const payload = (await fixture("outbound-manual.json")) as unknown as Array<{
      title: "outgoing_message";
      contact: { last_message?: string };
      info: {
        message: {
          channel_data: {
            message: {
              text?: string | { body: string } | null;
              attachments?: unknown[] | null;
            };
          };
        };
      };
    }>;
    payload[0]!.contact.last_message = "textul anterior al clientului";
    payload[0]!.info.message.channel_data.message.text = null;
    payload[0]!.info.message.channel_data.message.attachments = [];

    expect(() => parseSendPulseEvent(payload)).toThrow("SendPulse message event is missing text");
  });

  test("retains_incoming_last_message_fallback_and_marks_missing_attachments_false", async () => {
    const payload = (await fixture("incoming-messenger.json")) as unknown as Array<{
      contact: { last_message?: string };
      info: {
        message: {
          channel_data: {
            message: {
              text?: string | { body: string } | null;
              attachments?: unknown[] | null;
            };
          };
        };
      };
    }>;
    payload[0]!.contact.last_message = "fallback de intrare";
    payload[0]!.info.message.channel_data.message.text = null;
    payload[0]!.info.message.channel_data.message.attachments = null;

    const event = parseSendPulseEvent(payload);
    expect(event).toMatchObject({ text: "fallback de intrare", hasAttachments: false });
    expect(mapSendPulseEvent(event)).toMatchObject({
      payload: { hasAttachments: false },
    });
  });

  test("rejects_nonarray_attachments", async () => {
    const payload = (await fixture("incoming-instagram.json")) as unknown as Array<{
      info: {
        message: {
          channel_data: {
            message: { attachments?: unknown };
          };
        };
      };
    }>;
    payload[0]!.info.message.channel_data.message.attachments = {
      type: "image",
    };

    expect(() => parseSendPulseEvent(payload)).toThrow();
  });

  test("treats_nonempty_sticker_id_as_attachment_without_interpreting_it", async () => {
    const payload = (await fixture("incoming-instagram.json")) as unknown as Array<{
      info: {
        message: {
          channel_data: {
            message: {
              text?: string | { body: string } | null;
              sticker_id?: string;
            };
          };
        };
      };
    }>;
    payload[0]!.info.message.channel_data.message.text = null;
    payload[0]!.info.message.channel_data.message.sticker_id = "sticker-private-id";

    expect(parseSendPulseEvent(payload)).toMatchObject({
      text: "[unsupported-attachment]",
      hasAttachments: true,
    });
  });

  test("maps_messenger_incoming_message", async () => {
    const event = parseSendPulseEvent(await fixture("incoming-messenger.json"));
    const mapped = mapSendPulseEvent(event);

    expect(mapped).toMatchObject({
      providerEventId: "bot-messenger-demo:messenger:fb-mid-001",
      payload: {
        channel: "messenger",
        direction: "inbound",
        providerContactId: "contact-messenger-demo",
        providerMessageId: "fb-mid-001",
        text: "Aveți livrare în Bălți?",
        botId: "bot-messenger-demo",
        pageId: "fb-page-demo",
      },
    });
  });

  test("maps_facebook_comment_action_webhook_to_a_stable_inbound_message", async () => {
    const event = parseSendPulseEvent(
      await fixture("facebook-comment-action.json"),
    );
    const mapped = mapSendPulseEvent(event);

    expect(mapped).toMatchObject({
      provider: "sendpulse",
      providerEventId:
        "bot-messenger-demo:messenger:flow:comment_entry:contact-messenger-demo:1792745400",
      eventType: "message.inbound",
      occurredAt: new Date("2026-10-23T08:50:00.000Z"),
      payload: {
        channel: "messenger",
        direction: "inbound",
        providerContactId: "contact-messenger-demo",
        providerMessageId:
          "flow:comment_entry:contact-messenger-demo:1792745400",
        text: "TEST G3 — verificare automată",
        botId: "bot-messenger-demo",
        pageId: "fb-page-demo",
      },
    });
  });

  test("maps_outbound_observation_without_treating_it_as_inbound", async () => {
    const event = parseSendPulseEvent(await fixture("outbound-manual.json"));
    event.hasAttachments = true;
    const mapped = mapSendPulseEvent(event);

    expect(mapped).toMatchObject({
      kind: "outbound_observation",
      provider: "sendpulse",
      botId: "bot-instagram-demo",
      channel: "instagram",
      providerContactId: "contact-instagram-demo",
      providerMessageId: "ig-out-mid-001",
      text: "Vă răspunde operatorul acum.",
      observedAt: new Date("2026-10-18T12:02:00.000Z"),
      payload: { hasAttachments: true },
    });
  });

  test("accepted_inbound_returns_202_and_never_runs_ai_inline", async () => {
    const deps = routeDeps();
    const app = Fastify();
    registerSendPulseWebhook(app, deps);

    const response = await app.inject({
      method: "POST",
      url: "/webhooks/sendpulse/endpoint-secret-test",
      payload: await fixture("incoming-instagram.json"),
    });

    expect(response.statusCode).toBe(202);
    expect(deps.ingestEvent).toHaveBeenCalledOnce();
    expect(deps.observeOutbound).not.toHaveBeenCalled();
    await app.close();
  });

  test("duplicate_inbound_returns_200", async () => {
    const deps = routeDeps();
    deps.ingestEvent.mockResolvedValue("duplicate");
    const app = Fastify();
    registerSendPulseWebhook(app, deps);

    const response = await app.inject({
      method: "POST",
      url: "/webhooks/sendpulse/endpoint-secret-test",
      payload: await fixture("incoming-messenger.json"),
    });

    expect(response.statusCode).toBe(200);
    await app.close();
  });

  test("comment_action_is_acknowledged_without_ingesting_the_global_postback_twice", async () => {
    const deps = routeDeps();
    const app = Fastify();
    registerSendPulseWebhook(app, deps);

    const incoming = (await fixture("incoming-messenger.json")) as unknown as Array<{
      contact: { id: string; last_message?: string };
      date: number;
      info: {
        message: {
          channel_data: {
            message: { text?: string | { body: string }; postback?: unknown };
          };
        };
      };
    }>;
    incoming[0]!.contact.id = "contact-messenger-demo";
    incoming[0]!.contact.last_message = "Continuă testul G3-2";
    incoming[0]!.date = 1_792_745_400;
    incoming[0]!.info.message.channel_data.message.text = "Continuă testul G3-2";
    incoming[0]!.info.message.channel_data.message.postback = {
      title: "Continuă testul G3-2",
      payload: "continue-flow",
    };

    const action = (await fixture("facebook-comment-action.json")) as unknown as Array<{
      contact: { last_message?: string };
      date: number;
    }>;
    action[0]!.contact.last_message = "Continuă testul G3-2";
    action[0]!.date = 1_792_745_400;

    const incomingResponse = await app.inject({
      method: "POST",
      url: "/webhooks/sendpulse/endpoint-secret-test",
      payload: incoming,
    });
    const actionResponse = await app.inject({
      method: "POST",
      url: "/webhooks/sendpulse/endpoint-secret-test",
      payload: action,
    });

    expect(incomingResponse.statusCode).toBe(202);
    expect(actionResponse.statusCode).toBe(200);
    expect(actionResponse.json()).toEqual({ status: "duplicate" });
    expect(deps.ingestEvent).toHaveBeenCalledOnce();
    await app.close();
  });

  test("invalid_endpoint_token_returns_404_without_ingestion", async () => {
    const deps = routeDeps();
    const app = Fastify();
    registerSendPulseWebhook(app, deps);

    const response = await app.inject({
      method: "POST",
      url: "/webhooks/sendpulse/wrong-token",
      payload: await fixture("incoming-instagram.json"),
    });

    expect(response.statusCode).toBe(404);
    expect(deps.ingestEvent).not.toHaveBeenCalled();
    await app.close();
  });

  test("unknown_bot_returns_403_and_is_audited", async () => {
    const deps = routeDeps();
    const payload = (await fixture("incoming-instagram.json")) as unknown as Array<{
      bot: { id: string };
    }>;
    payload[0]!.bot.id = "unknown-bot";
    const app = Fastify();
    registerSendPulseWebhook(app, deps);

    const response = await app.inject({
      method: "POST",
      url: "/webhooks/sendpulse/endpoint-secret-test",
      payload,
    });

    expect(response.statusCode).toBe(403);
    expect(deps.auditRejected).toHaveBeenCalledWith("unknown_bot", payload);
    expect(deps.ingestEvent).not.toHaveBeenCalled();
    await app.close();
  });

  test("missing_provider_message_id_returns_400_and_is_audited", async () => {
    const deps = routeDeps();
    const payload = (await fixture("incoming-instagram.json")) as unknown as Array<{
      info: {
        message: {
          channel_data: {
            message_id?: string;
            message: { id?: string };
          };
        };
      };
    }>;
    delete payload[0]!.info.message.channel_data.message_id;
    delete payload[0]!.info.message.channel_data.message.id;
    const app = Fastify();
    registerSendPulseWebhook(app, deps);

    const response = await app.inject({
      method: "POST",
      url: "/webhooks/sendpulse/endpoint-secret-test",
      payload,
    });

    expect(response.statusCode).toBe(400);
    expect(deps.auditRejected).toHaveBeenCalledWith("malformed_payload", payload);
    expect(deps.ingestEvent).not.toHaveBeenCalled();
    await app.close();
  });

  test("malformed_payload_returns_400_and_is_audited", async () => {
    const deps = routeDeps();
    const app = Fastify();
    registerSendPulseWebhook(app, deps);

    const response = await app.inject({
      method: "POST",
      url: "/webhooks/sendpulse/endpoint-secret-test",
      payload: { unexpected: true },
    });

    expect(response.statusCode).toBe(400);
    expect(deps.auditRejected).toHaveBeenCalledWith("malformed_payload", {
      unexpected: true,
    });
    expect(deps.ingestEvent).not.toHaveBeenCalled();
    await app.close();
  });
});
