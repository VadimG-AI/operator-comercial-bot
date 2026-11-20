import { describe, expect, test, vi } from "vitest";

import { createSendReplyJobHandler } from "../../src/workers/sendReplyJob.js";
import type { JobRecord } from "../../src/queue/types.js";

function job(payload: unknown = { replyId: "reply-1" }): JobRecord {
  return {
    id: "job-1",
    jobType: "SEND_REPLY",
    state: "running",
    payload,
    attempts: 1,
    nextAttemptAt: new Date(),
    lockedBy: "worker",
    lockedUntil: new Date(),
    effectKey: "send-reply:reply-1",
    effectReceipt: null,
    lastErrorCode: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    completedAt: null,
  };
}

describe("SEND_REPLY worker handler", () => {
  test("delivers the referenced reply and records a deterministic receipt", async () => {
    const sendPreparedReply = vi.fn(async () => "sent" as const);
    const handler = createSendReplyJobHandler({ sendPreparedReply });

    await expect(handler(job())).resolves.toBe("send-reply:sent:reply-1");
    expect(sendPreparedReply).toHaveBeenCalledWith("reply-1");
  });

  test("turns provider retry into a job failure so the queue retries", async () => {
    const handler = createSendReplyJobHandler({
      sendPreparedReply: async () => "retry",
    });

    await expect(handler(job())).rejects.toThrow("SendPulse reply requires retry");
  });

  test("turns a fail-closed knowledge retry into a job failure so the queue retries", async () => {
    const handler = createSendReplyJobHandler({
      sendPreparedReply: async () => "retry",
    });

    await expect(handler(job())).rejects.toThrow("SendPulse reply requires retry");
  });

  test("suppresses delivery while the runtime emergency switch is off", async () => {
    const sendPreparedReply = vi.fn(async () => "sent" as const);
    const handler = createSendReplyJobHandler(
      { sendPreparedReply },
      async () => false,
    );

    await expect(handler(job())).resolves.toBe("send-reply:suppressed:reply-1");
    expect(sendPreparedReply).not.toHaveBeenCalled();
  });
});
