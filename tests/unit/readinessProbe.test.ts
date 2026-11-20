import { afterEach, describe, expect, test, vi } from "vitest";

import { createPool, createReadinessProbe } from "../../src/db/pool.js";
import { buildApp } from "../../src/http/app.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Pool fals: orice scriere ar trece prin `connect` (tranzacția BEGIN/INSERT/ROLLBACK de dinainte)
// sau printr-un `query` diferit de `SELECT 1`.
function fakePool(query: (sql: string) => Promise<unknown> = async () => ({ rows: [{ ok: 1 }] })) {
  return { query: vi.fn(query), connect: vi.fn() };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /health/ready", () => {
  test("runs only SELECT 1, never opens a transaction and exposes no switches", async () => {
    const pool = fakePool();
    const app = buildApp({ readiness: createReadinessProbe(pool) });

    const response = await app.inject({ method: "GET", url: "/health/ready" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ready" });
    expect(pool.query.mock.calls).toEqual([["SELECT 1"]]);
    expect(pool.connect).not.toHaveBeenCalled();
    const body = response.body.toLowerCase();
    for (const hidden of ["switch", "ai_raspunde", "ai_inregistreaza", "queuewritable", "databaseexposure"]) {
      expect(body).not.toContain(hidden);
    }
    await app.close();
  });

  test("answers 503 when the database is down, and does not write either", async () => {
    const pool = fakePool(async () => {
      throw new Error("connection refused");
    });
    const app = buildApp({ readiness: createReadinessProbe(pool) });

    const response = await app.inject({ method: "GET", url: "/health/ready" });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: "not_ready" });
    expect(pool.connect).not.toHaveBeenCalled();
    await app.close();
  });

  test("many requests inside 5 seconds cost one query", async () => {
    let time = 1_000;
    const pool = fakePool();
    const app = buildApp({ readiness: createReadinessProbe(pool, { now: () => time }) });

    for (let request = 0; request < 20; request += 1) {
      const response = await app.inject({ method: "GET", url: "/health/ready" });
      expect(response.statusCode).toBe(200);
    }
    expect(pool.query).toHaveBeenCalledTimes(1);

    time += 5_000;
    await app.inject({ method: "GET", url: "/health/ready" });
    expect(pool.query).toHaveBeenCalledTimes(2);
    await app.close();
  });
});

describe("readiness probe", () => {
  test("reuses the result for 5 seconds, then asks the database again", async () => {
    let time = 10_000;
    const pool = fakePool();
    const ready = createReadinessProbe(pool, { now: () => time });

    await expect(ready()).resolves.toBe(true);
    time += 4_999;
    await expect(ready()).resolves.toBe(true);
    expect(pool.query).toHaveBeenCalledTimes(1);

    time += 1;
    await expect(ready()).resolves.toBe(true);
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  test("reuses a failure for 5 seconds too, and recovers afterwards", async () => {
    let time = 0;
    let healthy = false;
    const pool = fakePool(async () => {
      if (!healthy) throw new Error("down");
      return { rows: [] };
    });
    const ready = createReadinessProbe(pool, { now: () => time });

    await expect(ready()).resolves.toBe(false);
    healthy = true;
    time += 4_999;
    await expect(ready()).resolves.toBe(false);
    expect(pool.query).toHaveBeenCalledTimes(1);

    time += 1;
    await expect(ready()).resolves.toBe(true);
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  test("simultaneous requests share one query", async () => {
    const gate = deferred<unknown>();
    const pool = fakePool(() => gate.promise);
    const ready = createReadinessProbe(pool);

    const calls = [ready(), ready(), ready()];
    expect(pool.query).toHaveBeenCalledTimes(1);

    gate.resolve({ rows: [] });
    await expect(Promise.all(calls)).resolves.toEqual([true, true, true]);
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  test("a query that never answers counts as not ready and does not block later checks", async () => {
    vi.useFakeTimers();
    let hang = true;
    const pool = fakePool(() => (hang ? new Promise<never>(() => {}) : Promise.resolve({ rows: [] })));
    const ready = createReadinessProbe(pool, { ttlMs: 5_000, probeTimeoutMs: 5_000 });

    const first = ready();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(first).resolves.toBe(false);

    hang = false;
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(ready()).resolves.toBe(true);
    expect(pool.query).toHaveBeenCalledTimes(2);
  });
});

describe("database pool", () => {
  test("keeps max 10 and sets connection and idle timeouts", async () => {
    const pool = createPool("postgres://user:secret@127.0.0.1:5432/app");
    const options = (pool as unknown as { options: Record<string, unknown> }).options;

    expect(options).toMatchObject({
      max: 10,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
    });
    await pool.end();
  });
});
