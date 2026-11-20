import { describe, expect, test } from "vitest";

import { createSendOrderConfirmationJobHandler } from "../../src/workers/sendOrderConfirmationJob.js";
import type { JobRecord } from "../../src/queue/types.js";

const confirmationJob: JobRecord = {
  id: "job-1",
  jobType: "SEND_ORDER_CONFIRMATION",
  state: "running",
  payload: { orderId: "order-1" },
  attempts: 1,
  nextAttemptAt: new Date(),
  lockedBy: "worker-1",
  lockedUntil: new Date(),
  effectKey: "confirm-order:order-1",
  effectReceipt: null,
  lastErrorCode: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  completedAt: null,
};

describe("SEND_ORDER_CONFIRMATION worker gate", () => {
  test("closes confirmation as pending-manual when automatic replies are off", async () => {
    const handler = createSendOrderConfirmationJobHandler({ staticEnabled: false });

    await expect(handler(confirmationJob)).resolves.toBe("send-order-confirmation:pending-manual:order-1");
  });

  test("closes pending-manual when AI_RASPUNDE is enabled without sending a message", async () => {
    const handler = createSendOrderConfirmationJobHandler({ staticEnabled: true });

    await expect(handler(confirmationJob)).resolves.toBe("send-order-confirmation:pending-manual:order-1");
  });
});
