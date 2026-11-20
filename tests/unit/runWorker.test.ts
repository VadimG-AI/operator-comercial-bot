import { describe, expect, test } from "vitest";

import { errorCodeFor } from "../../src/workers/runWorker.js";
import * as runWorkerModule from "../../src/workers/runWorker.js";
import type { JobRecord, JobRepository } from "../../src/queue/types.js";

describe("worker error diagnostics", () => {
  test.each([
    [new Error("customer text must never be stored"), "UNCLASSIFIED_ERROR"],
    [new Error("openai_structured_output_missing"), "openai_structured_output_missing"],
    [Object.assign(new Error("rate limited"), { status: 429 }), "HTTP_429"],
    [Object.assign(new Error("transport"), { name: "APIConnectionError" }), "APIConnectionError"],
  ])("maps failures to a sanitized stable code", (error, expected) => {
    expect(errorCodeFor(error)).toBe(expected);
  });

  test("deferral fails the running job at its exact retry time without completing it", async () => {
    const module = runWorkerModule as typeof runWorkerModule & {
      DeferredJobError?: new (retryAt: Date) => Error;
    };
    expect(module.DeferredJobError).toBeTypeOf("function");
    if (module.DeferredJobError === undefined) return;

    const retryAt = new Date("2026-11-04T12:00:00.000Z");
    const job = {
      id: "job-1",
      jobType: "GENERATE_SHADOW_REVIEW",
      state: "running",
      payload: {},
      attempts: 1,
      nextAttemptAt: new Date("2026-11-04T11:59:00.000Z"),
      lockedBy: "worker-1",
      lockedUntil: new Date("2026-11-04T12:01:00.000Z"),
      effectKey: "generate-shadow-review:conversation-1:1",
      effectReceipt: null,
      lastErrorCode: null,
      createdAt: new Date("2026-11-04T11:58:00.000Z"),
      updatedAt: new Date("2026-11-04T11:59:00.000Z"),
      completedAt: null,
    } satisfies JobRecord;
    const controller = new AbortController();
    const failCalls: Array<[string, string, Date | null]> = [];
    let completeCalls = 0;
    let claimed = false;
    const repository: JobRepository = {
      enqueueJob: async () => { throw new Error("not used"); },
      claimNextJob: async () => {
        if (claimed) return null;
        claimed = true;
        return job;
      },
      completeJob: async () => { completeCalls += 1; },
      failJob: async (jobId, errorCode, nextAttemptAt) => {
        failCalls.push([jobId, errorCode, nextAttemptAt]);
        controller.abort();
      },
    };

    await runWorkerModule.runWorker(
      {
        repository,
        workerId: "worker-1",
        leaseSeconds: 60,
        pollIntervalMs: 1,
        handler: async () => { throw new module.DeferredJobError!(retryAt); },
      },
      controller.signal,
    );

    expect(failCalls).toEqual([[job.id, "JOB_NOT_DUE", retryAt]]);
    expect(completeCalls).toBe(0);
  });
});
