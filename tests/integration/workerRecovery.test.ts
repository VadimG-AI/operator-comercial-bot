import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import { createJobRepository } from "../../src/queue/jobRepository.js";
import { runWorker } from "../../src/workers/runWorker.js";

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

describe("worker recovery", () => {
  test("restart_completes_expired_leased_job_effect_exactly_once", async () => {
    const expiredClaimAt = new Date(Date.now() - 2_000);
    const job = await repository.enqueueJob({
      jobType: "PROCESS_EVENT",
      payload: {},
      effectKey: "effect:restart-safe",
      nextAttemptAt: expiredClaimAt,
    });
    await repository.claimNextJob("crashed-worker", expiredClaimAt, 1);

    const effects: string[] = [];
    const controller = new AbortController();
    await runWorker(
      {
        repository,
        workerId: "replacement-worker",
        leaseSeconds: 60,
        pollIntervalMs: 5,
        async handler(claimed) {
          effects.push(claimed.effectKey);
          controller.abort();
          return "receipt:restart-safe";
        },
      },
      controller.signal,
    );

    const stored = await pool.query<{
      effect_receipt: string | null;
      state: string;
    }>("SELECT state, effect_receipt FROM jobs WHERE id = $1", [job.id]);
    const laterClaim = await repository.claimNextJob(
      "third-worker",
      new Date(Date.now() + 120_000),
      60,
    );

    expect(effects).toEqual(["effect:restart-safe"]);
    expect(stored.rows[0]).toEqual({
      state: "succeeded",
      effect_receipt: "receipt:restart-safe",
    });
    expect(laterClaim).toBeNull();
  });
});
