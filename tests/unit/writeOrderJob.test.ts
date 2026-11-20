import { describe, expect, test, vi } from "vitest";

import { createWriteOrderJobHandler } from "../../src/workers/writeOrderJob.js";
import { DeferredJobError } from "../../src/workers/runWorker.js";
import type { JobRecord } from "../../src/queue/types.js";

function job(payload: unknown = { orderId: "order-1" }): JobRecord {
  return {
    id: "job-1",
    jobType: "WRITE_ORDER",
    state: "running",
    payload,
    attempts: 1,
    nextAttemptAt: new Date(),
    lockedBy: "worker-1",
    lockedUntil: new Date(),
    effectKey: "write-order:order-1",
    effectReceipt: null,
    lastErrorCode: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    completedAt: null,
  };
}

describe("WRITE_ORDER worker gate", () => {
  test("defers approved order without touching the order service when either gate is off", async () => {
    const registerOrder = vi.fn();
    const runtimeSwitch = vi.fn().mockResolvedValue(true);
    const staticOff = createWriteOrderJobHandler({
      staticEnabled: false,
      runtimeSwitch,
      registerOrder,
    });

    await expect(staticOff(job())).rejects.toBeInstanceOf(DeferredJobError);
    expect(runtimeSwitch).not.toHaveBeenCalled();
    expect(registerOrder).not.toHaveBeenCalled();

    const runtimeOff = createWriteOrderJobHandler({
      staticEnabled: true,
      runtimeSwitch: vi.fn().mockResolvedValue(false),
      registerOrder,
    });
    await expect(runtimeOff(job())).rejects.toBeInstanceOf(DeferredJobError);
    expect(registerOrder).not.toHaveBeenCalled();
  });

  test("defers the job when the order service is still recovering a writing receipt", async () => {
    const handler = createWriteOrderJobHandler({
      staticEnabled: true,
      runtimeSwitch: vi.fn().mockResolvedValue(true),
      registerOrder: vi.fn().mockResolvedValue("retry"),
    });

    await expect(handler(job())).rejects.toBeInstanceOf(DeferredJobError);
  });

  test("registers only with both gates on and records the service result", async () => {
    const registerOrder = vi.fn().mockResolvedValue("written");
    const handler = createWriteOrderJobHandler({
      staticEnabled: true,
      runtimeSwitch: vi.fn().mockResolvedValue(true),
      registerOrder,
    });

    await expect(handler(job())).resolves.toBe("write-order:written:order-1");
    expect(registerOrder).toHaveBeenCalledOnce();
    expect(registerOrder).toHaveBeenCalledWith("order-1");
  });

  test("rejects malformed jobs before checking any gate", async () => {
    const runtimeSwitch = vi.fn();
    const registerOrder = vi.fn();
    const handler = createWriteOrderJobHandler({
      staticEnabled: true,
      runtimeSwitch,
      registerOrder,
    });

    await expect(handler(job({}))).rejects.toThrow(
      "Invalid WRITE_ORDER payload: orderId must be non-empty",
    );
    expect(runtimeSwitch).not.toHaveBeenCalled();
    expect(registerOrder).not.toHaveBeenCalled();
  });
});

describe("WRITE_ORDER retry window (audit C-5, 2026-11-10)", () => {
  const created = new Date("2026-11-11T10:00:00.000Z");
  const stuckJob = { ...job(), createdAt: created };

  test("keeps retrying quietly inside the window", async () => {
    const escalateStuckWrite = vi.fn();
    const handler = createWriteOrderJobHandler({
      staticEnabled: true,
      runtimeSwitch: async () => true,
      registerOrder: async () => "retry",
      escalateStuckWrite,
      now: () => new Date(created.getTime() + 29 * 60_000),
    });

    await expect(handler(stuckJob)).rejects.toBeInstanceOf(DeferredJobError);
    expect(escalateStuckWrite).not.toHaveBeenCalled();
  });

  test("after 30 minutes of failures the order goes to the operator and the job stops", async () => {
    const escalateStuckWrite = vi.fn(async () => true);
    const handler = createWriteOrderJobHandler({
      staticEnabled: true,
      runtimeSwitch: async () => true,
      registerOrder: async () => "retry",
      escalateStuckWrite,
      now: () => new Date(created.getTime() + 30 * 60_000),
    });

    await expect(handler(stuckJob)).resolves.toBe("write-order:needs_operator:order-1");
    expect(escalateStuckWrite).toHaveBeenCalledWith("order-1", "sheet_write_retry_exhausted");
  });

  test("a switched-off gate never escalates, it only waits", async () => {
    const escalateStuckWrite = vi.fn();
    const handler = createWriteOrderJobHandler({
      staticEnabled: true,
      runtimeSwitch: async () => false,
      registerOrder: vi.fn(),
      escalateStuckWrite,
      now: () => new Date(created.getTime() + 120 * 60_000),
    });

    await expect(handler(stuckJob)).rejects.toBeInstanceOf(DeferredJobError);
    expect(escalateStuckWrite).not.toHaveBeenCalled();
  });
});
