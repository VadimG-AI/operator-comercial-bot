import { describe, expect, test, vi } from "vitest";

import type { InboundEvent, OutboundObservation } from "../../src/domain/types.js";
import { buildApp } from "../../src/http/app.js";

describe("application webhook wiring", () => {
  test("registers the SendPulse route when dependencies are supplied", async () => {
    const ingestEvent = vi.fn<
      (input: InboundEvent) => Promise<"accepted" | "duplicate">
    >();
    ingestEvent.mockResolvedValue("accepted");
    const observeOutbound = vi.fn<
      (input: OutboundObservation) => Promise<"own" | "manual">
    >();
    observeOutbound.mockResolvedValue("manual");

    const app = buildApp({
      readiness: async () => true,
      sendPulseWebhook: {
        endpointToken: "staging-webhook-token",
        allowedBotIds: new Set(["bot-messenger-test"]),
        ingestEvent,
        observeOutbound,
        auditRejected: vi.fn(async () => undefined),
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/webhooks/sendpulse/staging-webhook-token",
      payload: { unexpected: true },
    });

    expect(response.statusCode).toBe(400);
    await app.close();
  });

  test("does not expose a placeholder route without dependencies", async () => {
    const app = buildApp({ readiness: async () => true });

    const response = await app.inject({
      method: "POST",
      url: "/webhooks/sendpulse/anything",
      payload: {},
    });

    expect(response.statusCode).toBe(404);
    await app.close();
  });

  test("registers Instagram verification only when its dependencies are supplied", async () => {
    const app = buildApp({
      readiness: async () => true,
      instagramWebhook: {
        appId: "instagram-app",
        businessId: "instagram-business",
        appSecret: "instagram-secret",
        verifyToken: "instagram-verify",
        ingestEvent: vi.fn(async () => "accepted" as const),
        observeOutboundMessage: vi.fn(async () => "manual" as const),
        auditRejected: vi.fn(async () => undefined),
      },
    });

    const response = await app.inject({
      method: "GET",
      url: "/webhooks/instagram?hub.mode=subscribe&hub.verify_token=instagram-verify&hub.challenge=ready",
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("ready");
    await app.close();
  });

  test("keeps Instagram route absent when dependencies are omitted", async () => {
    const app = buildApp({ readiness: async () => true });

    const response = await app.inject({
      method: "GET",
      url: "/webhooks/instagram?hub.mode=subscribe&hub.verify_token=anything&hub.challenge=ready",
    });

    expect(response.statusCode).toBe(404);
    await app.close();
  });
});
