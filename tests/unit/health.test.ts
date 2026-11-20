import { describe, expect, test, vi } from "vitest";

import { buildApp } from "../../src/http/app.js";

describe("health endpoints", () => {
  test("live_returns_ok_without_checking_dependencies", async () => {
    const readiness = vi.fn(async () => false);
    const app = buildApp({ readiness });

    const response = await app.inject({ method: "GET", url: "/health/live" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    expect(readiness).not.toHaveBeenCalled();
    await app.close();
  });

  test("ready_returns_200_when_dependencies_are_ready", async () => {
    const readiness = vi.fn(async () => true);
    const app = buildApp({ readiness });

    const response = await app.inject({ method: "GET", url: "/health/ready" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ready" });
    expect(readiness).toHaveBeenCalledOnce();
    await app.close();
  });

  test("ready_returns_503_when_dependencies_are_not_ready", async () => {
    const readiness = vi.fn(async () => false);
    const app = buildApp({ readiness });

    const response = await app.inject({ method: "GET", url: "/health/ready" });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: "not_ready" });
    expect(readiness).toHaveBeenCalledOnce();
    await app.close();
  });
});
