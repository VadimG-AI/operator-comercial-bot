import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import { createJobRepository } from "../../src/queue/jobRepository.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

const pool = createPool(databaseUrl);
const repository = createJobRepository(pool);

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE jobs CASCADE");
});

afterAll(async () => {
  await pool.end();
});

describe("durable job repository", () => {
  test("twenty_concurrent_workers_claim_one_job_once", async () => {
    const now = new Date("2026-10-18T12:00:00.000Z");
    await repository.enqueueJob({
      jobType: "PROCESS_EVENT",
      payload: { inboundEventId: "event-1" },
      effectKey: "effect:concurrent-1",
      nextAttemptAt: now,
    });

    const claims = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        repository.claimNextJob(`worker-${index}`, now, 60),
      ),
    );
    const claimed = claims.filter((job) => job !== null);

    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.attempts).toBe(1);
  });

  test("retries_keep_effect_key_and_end_failed_after_attempt_three", async () => {
    const attemptOneAt = new Date("2026-10-18T12:00:00.000Z");
    const retryOneAt = new Date(attemptOneAt.getTime() + 30_000);
    const retryTwoAt = new Date(retryOneAt.getTime() + 5 * 60_000);
    const retryThreeAt = new Date(retryTwoAt.getTime() + 30 * 60_000);
    const original = await repository.enqueueJob({
      jobType: "PROCESS_EVENT",
      payload: {},
      effectKey: "effect:stable-retry",
      nextAttemptAt: attemptOneAt,
    });

    const attemptOne = await repository.claimNextJob("worker-1", attemptOneAt, 60);
    expect(attemptOne?.attempts).toBe(1);
    expect(attemptOne?.effectKey).toBe(original.effectKey);
    await repository.failJob(original.id, "TEMPORARY", retryOneAt);

    const attemptTwo = await repository.claimNextJob("worker-2", retryOneAt, 60);
    expect(attemptTwo?.attempts).toBe(2);
    expect(attemptTwo?.effectKey).toBe(original.effectKey);
    await repository.failJob(original.id, "TEMPORARY", retryTwoAt);

    const attemptThree = await repository.claimNextJob("worker-3", retryTwoAt, 60);
    expect(attemptThree?.attempts).toBe(3);
    expect(attemptThree?.effectKey).toBe(original.effectKey);
    await repository.failJob(original.id, "TEMPORARY", retryThreeAt);

    const stored = await pool.query<{
      attempts: number;
      effect_key: string;
      next_attempt_at: Date;
      state: string;
    }>(
      `SELECT attempts, effect_key, next_attempt_at, state
       FROM jobs WHERE id = $1`,
      [original.id],
    );
    expect(stored.rows[0]).toMatchObject({
      attempts: 3,
      effect_key: original.effectKey,
      state: "failed",
    });
    expect(stored.rows[0]?.next_attempt_at).toEqual(retryThreeAt);
  });

  test("deferred jobs do not consume the three-attempt failure budget", async () => {
    const initial = new Date("2026-10-18T12:00:00.000Z");
    const original = await repository.enqueueJob({
      jobType: "GENERATE_SHADOW_REVIEW",
      payload: { conversationId: "conversation-1", generation: 1 },
      effectKey: "effect:deferred-version-fence",
      nextAttemptAt: initial,
    });

    for (let index = 0; index < 4; index += 1) {
      const dueAt = new Date(initial.getTime() + index * 30_000);
      const claimed = await repository.claimNextJob(`old-worker-${index}`, dueAt, 60);
      expect(claimed?.id).toBe(original.id);
      expect(claimed?.attempts).toBe(1);
      await repository.failJob(
        original.id,
        "JOB_NOT_DUE",
        new Date(dueAt.getTime() + 30_000),
      );
    }

    const stored = await pool.query<{
      attempts: number;
      state: string;
      last_error_code: string;
    }>("SELECT attempts, state, last_error_code FROM jobs WHERE id=$1", [original.id]);
    expect(stored.rows[0]).toEqual({
      attempts: 0,
      state: "queued",
      last_error_code: "JOB_NOT_DUE",
    });
  });

  test("expired_lease_is_reclaimed_after_worker_crash", async () => {
    const firstClaimAt = new Date("2026-10-18T12:00:00.000Z");
    const afterExpiry = new Date(firstClaimAt.getTime() + 2_000);
    const original = await repository.enqueueJob({
      jobType: "PROCESS_EVENT",
      payload: {},
      effectKey: "effect:expired-lease",
      nextAttemptAt: firstClaimAt,
    });

    const abandoned = await repository.claimNextJob("crashed", firstClaimAt, 1);
    const reclaimed = await repository.claimNextJob("replacement", afterExpiry, 60);

    expect(abandoned?.id).toBe(original.id);
    expect(reclaimed?.id).toBe(original.id);
    expect(reclaimed?.attempts).toBe(2);
  });

  test("completed_effect_key_cannot_be_enqueued_or_executed_twice", async () => {
    const now = new Date("2026-10-18T12:00:00.000Z");
    const original = await repository.enqueueJob({
      jobType: "WRITE_ORDER",
      payload: { orderId: "order-1" },
      effectKey: "effect:order-1",
      nextAttemptAt: now,
    });
    await repository.claimNextJob("worker-1", now, 60);
    await repository.completeJob(original.id, "receipt-1");

    const duplicate = await repository.enqueueJob({
      jobType: "WRITE_ORDER",
      payload: { orderId: "order-1" },
      effectKey: "effect:order-1",
      nextAttemptAt: now,
    });
    const secondClaim = await repository.claimNextJob(
      "worker-2",
      new Date(now.getTime() + 120_000),
      60,
    );

    expect(duplicate.id).toBe(original.id);
    expect(duplicate.state).toBe("succeeded");
    expect(duplicate.effectReceipt).toBe("receipt-1");
    expect(secondClaim).toBeNull();
  });
});
