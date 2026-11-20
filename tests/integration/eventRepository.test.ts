import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { createPool } from "../../src/db/pool.js";
import { createEventRepository } from "../../src/db/eventRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import type { InboundEvent } from "../../src/domain/types.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

const pool = createPool(databaseUrl);
const repository = createEventRepository(pool);

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE inbound_events, jobs CASCADE");
});

afterAll(async () => {
  await pool.end();
});

describe("event repository", () => {
  test("duplicate_provider_event_is_stored_and_enqueued_once", async () => {
    const event: InboundEvent = {
      provider: "sendpulse",
      providerEventId: "event-duplicate-001",
      eventType: "message.received",
      occurredAt: new Date("2026-10-18T12:00:00.000Z"),
      payload: { text: "Bună, cât costă?" },
    };

    await expect(repository.ingestEvent(event)).resolves.toBe("accepted");
    await expect(repository.ingestEvent(event)).resolves.toBe("duplicate");

    const eventCount = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM inbound_events",
    );
    const jobCount = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM jobs WHERE job_type = 'PROCESS_EVENT'",
    );

    expect(eventCount.rows[0]?.count).toBe("1");
    expect(jobCount.rows[0]?.count).toBe("1");
  });
});
