import { describe, expect, test, vi } from "vitest";

import type { SendPulseClient } from "../../src/channels/sendpulse/client.js";
import {
  createOutboundService,
  type OutboundReplyStore,
  type PreparedReply,
} from "../../src/channels/sendpulse/outboundService.js";
import { loadConfig } from "../../src/config.js";

function store(provider: string, channel = provider === "meta" ? "messenger" : "legacy"): OutboundReplyStore {
  const reply: PreparedReply = {
    id: "reply-1",
    recipientId: "contact-1",
    text: "Salut",
    effectKey: "k",
    status: "approved",
    channel,
    provider,
  };
  return {
    claimReply: vi.fn(async () => ({ status: "claimed" as const, reply })),
    markSent: vi.fn(async () => undefined),
    markRetry: vi.fn(async () => undefined),
    blockForOperator: vi.fn(async () => undefined),
    confirmClaim: vi.fn(async () => true),
  };
}

function client(id: string): SendPulseClient {
  return { sendText: vi.fn(async () => ({ providerMessageId: id })) };
}

const allow = async () => ({ allowed: true as const });

describe("reply routing by channel", () => {
  test("a Meta reply goes through the Meta client and guard only", async () => {
    const sendPulse = client("sp");
    const meta = client("mid");
    const sendPulseGuard = vi.fn(allow);
    const metaGuard = vi.fn(allow);
    const replies = store("meta");
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: replies,
      client: sendPulse,
      contextGuard: sendPulseGuard,
      metaClient: meta,
      metaContextGuard: metaGuard,
    });

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("sent");
    expect(meta.sendText).toHaveBeenCalledTimes(1);
    expect(metaGuard).toHaveBeenCalledTimes(1);
    expect(sendPulse.sendText).not.toHaveBeenCalled();
    expect(sendPulseGuard).not.toHaveBeenCalled();
    expect(replies.markSent).toHaveBeenCalledWith("reply-1", "mid");
  });

  test("a SendPulse reply never leaves through Meta", async () => {
    const sendPulse = client("sp");
    const meta = client("mid");
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: store("sendpulse", "legacy"),
      client: sendPulse,
      contextGuard: allow,
      metaClient: meta,
      metaContextGuard: allow,
    });

    await service.sendPreparedReply("reply-1");
    expect(sendPulse.sendText).toHaveBeenCalledTimes(1);
    expect(meta.sendText).not.toHaveBeenCalled();
  });

  test("an Instagram reply goes through only the Instagram client and guard", async () => {
    const sendPulse = client("sp");
    const meta = client("mid");
    const instagram = client("iid");
    const sendPulseGuard = vi.fn(allow);
    const metaGuard = vi.fn(allow);
    const instagramGuard = vi.fn(allow);
    const replies = store("meta", "instagram");
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: replies,
      client: sendPulse,
      contextGuard: sendPulseGuard,
      metaClient: meta,
      metaContextGuard: metaGuard,
      instagramClient: instagram,
      instagramContextGuard: instagramGuard,
    });

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("sent");
    expect(instagram.sendText).toHaveBeenCalledTimes(1);
    expect(instagramGuard).toHaveBeenCalledTimes(1);
    expect(sendPulse.sendText).not.toHaveBeenCalled();
    expect(sendPulseGuard).not.toHaveBeenCalled();
    expect(meta.sendText).not.toHaveBeenCalled();
    expect(metaGuard).not.toHaveBeenCalled();
    expect(replies.markSent).toHaveBeenCalledWith("reply-1", "iid");
  });

  test("a Meta reply without Meta configuration goes to the operator", async () => {
    const replies = store("meta");
    const sendPulse = client("sp");
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: replies,
      client: sendPulse,
      contextGuard: allow,
    });

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(replies.blockForOperator).toHaveBeenCalledWith(
      "reply-1",
      "context_history_unavailable",
    );
    expect(sendPulse.sendText).not.toHaveBeenCalled();
  });

  test("the Meta client does not send while AI_RASPUNDE is off", async () => {
    const meta = client("mid");
    const service = createOutboundService({
      aiResponds: false,
      sendMode: "approval",
      store: store("meta"),
      metaClient: meta,
      metaContextGuard: allow,
    });

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(meta.sendText).not.toHaveBeenCalled();
  });

  test("a_new_customer_message_suppresses_the_stale_reply_without_handing_the_chat_to_an_operator", async () => {
    const replies = store("meta");
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "live",
      store: replies,
      metaClient: client("must-not-send"),
      metaContextGuard: async () => ({ allowed: false, reason: "context_changed" }),
    });

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(replies.blockForOperator).toHaveBeenCalledWith(
      "reply-1",
      "context_changed",
      false,
    );
  });
});

describe("Meta configuration", () => {
  const base = { DATABASE_URL: "postgresql://x" };
  const full = {
    ...base,
    META_APP_ID: "1360500916006838",
    META_PAGE_ID: "111",
    META_VERIFY_TOKEN: "v",
    META_APP_SECRET_FILE: "/run/secrets/meta-app-secret",
    META_PAGE_ACCESS_TOKEN_FILE: "/run/secrets/meta-page-token",
  };

  test("stays off by default", () => {
    expect(loadConfig(base).meta).toBeUndefined();
  });

  test("loads complete settings with the current Graph version", () => {
    expect(loadConfig(full).meta).toMatchObject({ pageId: "111", graphVersion: "v26.0" });
  });

  test("refuses a half configured route", () => {
    const { META_VERIFY_TOKEN: _omitted, ...partial } = full;
    expect(() => loadConfig(partial)).toThrow("Meta configuration is incomplete");
  });
});
