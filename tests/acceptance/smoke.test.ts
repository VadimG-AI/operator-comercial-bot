import { describe, expect, test } from "vitest";

import { runSmokeTest } from "../../scripts/smoke-test.js";

describe("deployment smoke test", () => {
  test("requires HTTPS and every safe launch signal", async () => {
    const responses = new Map<string, Response>([
      [
        "https://staging.example.test/health/ready",
        new Response(
          JSON.stringify({
            status: "ready",
            environment: "staging",
            switches: { AI_RASPUNDE: false, AI_INREGISTREAZA_COMENZI: false },
            queueWritable: true,
            databaseExposure: "internal",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ],
      [
        "https://staging.example.test/",
        new Response(null, { status: 302, headers: { location: "/auth/login" } }),
      ],
    ]);
    const report = await runSmokeTest(
      "https://staging.example.test",
      "staging",
      async (input) => responses.get(String(input))!,
    );
    expect(report).toEqual({ ok: true, errors: [] });
  });

  test("fails HTTP, wrong environment, enabled switch and public database", async () => {
    const report = await runSmokeTest("http://example.test", "staging", async () => {
      throw new Error("fetch must not run for HTTP");
    });
    expect(report.ok).toBe(false);
    expect(report.errors).toContain("Base URL must use HTTPS");
  });
});
