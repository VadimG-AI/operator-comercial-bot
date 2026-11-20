import { describe, expect, test, vi } from "vitest";

import type { SendPulseClient } from "../../src/channels/sendpulse/client.js";
import {
  createOutboundService,
  type OutboundReplyStore,
  type PreparedReply,
} from "../../src/channels/sendpulse/outboundService.js";

function makeStore(provider: string, channel?: string): OutboundReplyStore {
  const reply = {
    id: "reply-1",
    recipientId: "contact-1",
    text: "Răspuns test",
    effectKey: "reply:1",
    status: "approved" as const,
    provider,
    ...(channel === undefined ? {} : { channel }),
  } as PreparedReply;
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

describe("exact outbound channel routing", () => {
  test.each([
    { name: "SendPulse legacy", provider: "sendpulse", channel: "legacy", route: "sendpulse" },
    { name: "Meta Messenger", provider: "meta", channel: "messenger", route: "messenger" },
    { name: "Meta Instagram", provider: "meta", channel: "instagram", route: "instagram" },
  ] as const)("$name calls only its client and guard", async ({ provider, channel, route }) => {
    const replies = makeStore(provider, channel);
    const sendPulse = client("sp");
    const meta = client("mid");
    const instagram = client("iid");
    const sendPulseGuard = vi.fn(allow);
    const metaGuard = vi.fn(allow);
    const instagramGuard = vi.fn(allow);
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
    expect(sendPulse.sendText).toHaveBeenCalledTimes(route === "sendpulse" ? 1 : 0);
    expect(sendPulseGuard).toHaveBeenCalledTimes(route === "sendpulse" ? 1 : 0);
    expect(meta.sendText).toHaveBeenCalledTimes(route === "messenger" ? 1 : 0);
    expect(metaGuard).toHaveBeenCalledTimes(route === "messenger" ? 1 : 0);
    expect(instagram.sendText).toHaveBeenCalledTimes(route === "instagram" ? 1 : 0);
    expect(instagramGuard).toHaveBeenCalledTimes(route === "instagram" ? 1 : 0);
  });

  test.each([
    { name: "an unknown channel", provider: "meta", channel: "whatsapp" },
    { name: "a missing channel", provider: "meta", channel: undefined },
    { name: "an unknown provider/channel tuple", provider: "unknown", channel: "legacy" },
  ])("$name fails closed without selecting a client", async ({ provider, channel }) => {
    const replies = makeStore(provider, channel);
    const sendPulse = client("sp");
    const meta = client("mid");
    const instagram = client("iid");
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: replies,
      client: sendPulse,
      contextGuard: allow,
      metaClient: meta,
      metaContextGuard: allow,
      instagramClient: instagram,
      instagramContextGuard: allow,
    });

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(replies.blockForOperator).toHaveBeenCalledWith(
      "reply-1",
      "context_history_unavailable",
    );
    expect(sendPulse.sendText).not.toHaveBeenCalled();
    expect(meta.sendText).not.toHaveBeenCalled();
    expect(instagram.sendText).not.toHaveBeenCalled();
  });

  test.each([
    { name: "Instagram client", instagramClient: false, instagramContextGuard: true },
    { name: "Instagram guard", instagramClient: true, instagramContextGuard: false },
  ])("missing $name fails closed", async ({ instagramClient: hasClient, instagramContextGuard: hasGuard }) => {
    const replies = makeStore("meta", "instagram");
    const sendPulse = client("sp");
    const meta = client("mid");
    const instagram = client("iid");
    const instagramGuard = vi.fn(allow);
    const service = createOutboundService({
      aiResponds: true,
      sendMode: "approval",
      store: replies,
      client: sendPulse,
      contextGuard: allow,
      metaClient: meta,
      metaContextGuard: allow,
      ...(hasClient ? { instagramClient: instagram } : {}),
      ...(hasGuard ? { instagramContextGuard: instagramGuard } : {}),
    });

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(replies.blockForOperator).toHaveBeenCalledWith(
      "reply-1",
      "context_history_unavailable",
    );
    expect(sendPulse.sendText).not.toHaveBeenCalled();
    expect(meta.sendText).not.toHaveBeenCalled();
    expect(instagram.sendText).not.toHaveBeenCalled();
    expect(instagramGuard).not.toHaveBeenCalled();
  });

  test("unavailable Instagram history fails closed without falling back to neighboring channels", async () => {
    const replies = makeStore("meta", "instagram");
    const sendPulse = client("sp");
    const meta = client("mid");
    const instagram = client("iid");
    const sendPulseGuard = vi.fn(allow);
    const metaGuard = vi.fn(allow);
    const instagramGuard = vi.fn(async () => ({
      allowed: false as const,
      reason: "context_history_unavailable" as const,
    }));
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

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(replies.blockForOperator).toHaveBeenCalledWith(
      "reply-1",
      "context_history_unavailable",
    );
    expect(instagramGuard).toHaveBeenCalledOnce();
    expect(sendPulseGuard).not.toHaveBeenCalled();
    expect(metaGuard).not.toHaveBeenCalled();
    expect(sendPulse.sendText).not.toHaveBeenCalled();
    expect(meta.sendText).not.toHaveBeenCalled();
    expect(instagram.sendText).not.toHaveBeenCalled();
  });
});
