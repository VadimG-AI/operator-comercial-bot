import { describe, expect, test, vi } from "vitest";

import type { SendPulseClient } from "../../src/channels/sendpulse/client.js";
import {
  createOutboundService,
  type OutboundReplyStore,
  type PreparedReply,
} from "../../src/channels/sendpulse/outboundService.js";

function harness(options?: {
  aiResponds?: boolean;
  sendMode?: "off" | "shadow" | "approval" | "live";
  approved?: boolean;
  guardResult?: { allowed: true } | { allowed: false; reason: "context_changed" | "context_has_attachments" | "context_history_unavailable" | "context_answered_by_page" };
  followUp?: boolean;
  missingGuard?: boolean;
  guardThrows?: boolean;
}) {
  const reply: PreparedReply = {
    id: "reply-1",
    recipientId: "contact-1",
    text: "Bună! Setul costă 499 lei.",
    effectKey: "sendpulse-reply:reply-1",
    status: options?.approved === false ? "pending" : "approved",
    channel: "instagram",
    provider: "meta",
    ...(options?.followUp ? { followUp: true } : {}),
  };
  let sent = false;

  const store: OutboundReplyStore = {
    claimReply: vi.fn(async (_replyId, requireApproval) => {
      if (sent) {
        return { status: "already_sent" as const };
      }
      if (requireApproval && reply.status !== "approved") {
        return { status: "blocked" as const };
      }
      return { status: "claimed" as const, reply };
    }),
    markSent: vi.fn(async () => {
      sent = true;
    }),
    markRetry: vi.fn(async () => undefined),
    blockForOperator: vi.fn(async () => undefined),
    confirmClaim: vi.fn(async () => true),
  };
  const client: SendPulseClient = {
    sendText: vi.fn(async () => ({ providerMessageId: "provider-mid-1" })),
  };
  const service = createOutboundService({
    aiResponds: options?.aiResponds ?? true,
    sendMode: options?.sendMode ?? "live",
    store,
    instagramClient: client,
    ...(options?.missingGuard ? {} : {
      instagramContextGuard: vi.fn(async () => {
        if (options?.guardThrows) throw new Error("simulated failure with private detail");
        return options?.guardResult ?? { allowed: true as const };
      }),
    }),
  });

  return { client, service, store };
}

describe("outbound service", () => {
  test.each([
    "context_has_attachments", "context_history_unavailable",
  ] as const)("blocks %s without sending or retrying and requests operator", async (reason) => {
    const { client, service, store } = harness({ guardResult: { allowed: false, reason } });
    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(client.sendText).not.toHaveBeenCalled();
    expect(store.markRetry).not.toHaveBeenCalled();
    expect(store.blockForOperator).toHaveBeenCalledWith("reply-1", reason);
  });

  test("a newer customer message suppresses the stale reply without requesting an operator", async () => {
    const { client, service, store } = harness({
      guardResult: { allowed: false, reason: "context_changed" },
    });
    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(client.sendText).not.toHaveBeenCalled();
    expect(store.markRetry).not.toHaveBeenCalled();
    expect(store.blockForOperator).toHaveBeenCalledWith("reply-1", "context_changed", false);
  });

  test("a page answer suppresses the reply without handing the chat to an operator", async () => {
    const { client, service, store } = harness({
      guardResult: { allowed: false, reason: "context_answered_by_page" },
    });
    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(client.sendText).not.toHaveBeenCalled();
    expect(store.blockForOperator).toHaveBeenCalledWith("reply-1", "context_answered_by_page", false);
  });

  test("a blocked follow-up is dropped without handing the chat to an operator", async () => {
    const { client, service, store } = harness({
      followUp: true,
      guardResult: { allowed: false, reason: "context_changed" },
    });
    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(client.sendText).not.toHaveBeenCalled();
    expect(store.blockForOperator).toHaveBeenCalledWith("reply-1", "context_changed", false);
  });

  test("missing context guard fails closed", async () => {
    const { client, service, store } = harness({ missingGuard: true });
    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(client.sendText).not.toHaveBeenCalled();
    expect(store.blockForOperator).toHaveBeenCalledWith("reply-1", "context_history_unavailable");
  });

  test("unexpected guard errors become a safe operator handoff without automatic retry", async () => {
    const { client, service, store } = harness({ guardThrows: true });
    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(client.sendText).not.toHaveBeenCalled();
    expect(store.markRetry).not.toHaveBeenCalled();
    expect(store.blockForOperator).toHaveBeenCalledWith("reply-1", "context_history_unavailable");
  });

  test("rechecks database gates after the history read", async () => {
    const { client, service, store } = harness();
    vi.mocked(store.confirmClaim).mockResolvedValueOnce(false);
    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(client.sendText).not.toHaveBeenCalled();
    expect(store.blockForOperator).toHaveBeenCalledWith("reply-1", "context_changed");
  });

  test("a newer inbound at the final fence suppresses without an operator handoff", async () => {
    const { client, service, store } = harness();
    vi.mocked(store.confirmClaim).mockResolvedValueOnce("context_changed");
    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("suppressed");
    expect(client.sendText).not.toHaveBeenCalled();
    expect(store.blockForOperator).toHaveBeenCalledWith("reply-1", "context_changed", false);
  });

  test.each(["off", "shadow"] as const)(
    "send_mode_%s_never_calls_provider",
    async (sendMode) => {
      const { client, service, store } = harness({ sendMode });

      await expect(service.sendPreparedReply("reply-1")).resolves.toBe(
        "suppressed",
      );
      expect(client.sendText).not.toHaveBeenCalled();
      expect(store.claimReply).not.toHaveBeenCalled();
    },
  );

  test("ai_raspunde_false_suppresses_delivery", async () => {
    const { client, service, store } = harness({ aiResponds: false });

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe(
      "suppressed",
    );
    expect(client.sendText).not.toHaveBeenCalled();
    expect(store.claimReply).not.toHaveBeenCalled();
  });

  test("approval_mode_requires_approved_reply", async () => {
    const { client, service } = harness({
      sendMode: "approval",
      approved: false,
    });

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe(
      "suppressed",
    );
    expect(client.sendText).not.toHaveBeenCalled();
  });

  test("live_mode_sends_once_and_records_provider_receipt", async () => {
    const { client, service, store } = harness({ sendMode: "live" });

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("sent");
    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("sent");

    expect(client.sendText).toHaveBeenCalledOnce();
    expect(client.sendText).toHaveBeenCalledWith({
      recipientId: "contact-1",
      text: "Bună! Setul costă 499 lei.",
      effectKey: "sendpulse-reply:reply-1",
    });
    expect(store.markSent).toHaveBeenCalledWith("reply-1", "provider-mid-1");
  });

  test("provider_failure_marks_reply_for_retry", async () => {
    const { client, service, store } = harness({ sendMode: "live" });
    vi.mocked(client.sendText).mockRejectedValueOnce(new Error("timeout"));

    await expect(service.sendPreparedReply("reply-1")).resolves.toBe("retry");
    expect(store.markRetry).toHaveBeenCalledWith("reply-1", "Error");
  });
});
