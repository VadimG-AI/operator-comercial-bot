import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import {
  renderStagingAcceptanceMarkdown,
  runStagingAcceptance,
  runStagingAcceptanceCli,
  type StagingAcceptanceInput,
  type StagingScenarioStatus,
} from "../../scripts/run-staging-acceptance.js";

const CANONICAL_SCENARIO_IDS = [
  "messenger_inbound",
  "instagram_inbound",
  "comment_entry",
  "manual_takeover_24h",
  "duplicate_delivery_x3",
  "openai_failure",
  "sheets_timeout",
  "shopify_lost_webhook_reconciliation",
  "container_kill_restart",
  "backup_restore",
  "replies_kill_switch",
  "orders_kill_switch",
  "sendpulse_cleanup_dry_run",
] as const;

const FIXED_TIME = "2026-10-23T10:15:30.000Z";

function allPassInput(): StagingAcceptanceInput {
  return {
    generatedAt: FIXED_TIME,
    scenarios: Object.fromEntries(
      CANONICAL_SCENARIO_IDS.map((id) => [
        id,
        {
          status: "PASS" as const,
          timestamp: FIXED_TIME,
          evidence: `fixture:${id}`,
        },
      ]),
    ),
  };
}

describe("staging acceptance harness", () => {
  test("all scenarios PASS yields overall PASS in canonical order", async () => {
    const report = await runStagingAcceptance(allPassInput());

    expect(report.overallStatus).toBe("PASS");
    expect(report.scenarios.map((scenario) => scenario.id)).toEqual(CANONICAL_SCENARIO_IDS);
    expect(report.scenarios.every((scenario) => scenario.status === "PASS")).toBe(true);
  });

  test.each(["FAIL", "NOT_RUN"] as const)(
    "a %s result makes the overall report FAIL",
    async (status: StagingScenarioStatus) => {
      const input = allPassInput();
      const scenarios = { ...input.scenarios };
      const original = scenarios.messenger_inbound;
      if (original === undefined) throw new Error("Fixture is missing messenger_inbound");
      scenarios.messenger_inbound = { ...original, status };

      const report = await runStagingAcceptance({ ...input, scenarios });

      expect(report.overallStatus).toBe("FAIL");
    },
  );

  test("a missing scenario is represented as NOT_RUN and makes the report FAIL", async () => {
    const input = allPassInput();
    const scenarios = { ...input.scenarios };
    delete scenarios.messenger_inbound;

    const report = await runStagingAcceptance({ ...input, scenarios });

    expect(report.overallStatus).toBe("FAIL");
    expect(report.scenarios[0]).toMatchObject({
      id: "messenger_inbound",
      status: "NOT_RUN",
      timestamp: null,
      evidence: null,
    });
  });

  test.each([
    ["missing evidence", { status: "PASS", timestamp: FIXED_TIME }],
    ["missing timestamp", { status: "PASS", evidence: "fixture:messenger_inbound" }],
    ["invalid timestamp", { status: "PASS", timestamp: "yesterday", evidence: "fixture" }],
    ["empty evidence", { status: "PASS", timestamp: FIXED_TIME, evidence: "  " }],
  ])("rejects PASS with %s", async (_caseName, result) => {
    await expect(
      runStagingAcceptance({
        generatedAt: FIXED_TIME,
        scenarios: { messenger_inbound: result },
      } as StagingAcceptanceInput),
    ).rejects.toThrow(/messenger_inbound/);
  });

  test("renderer omits arbitrary fields and raw evidence that may contain PII", async () => {
    const input = allPassInput();
    const scenarios = { ...input.scenarios };
    const messengerEvidence = {
      status: "PASS",
      timestamp: FIXED_TIME,
      evidence: "customer@example.com 0670123456",
      customerEmail: "customer@example.com",
    };
    const untrustedScenarios = {
      ...scenarios,
      messenger_inbound: messengerEvidence,
    } as unknown as StagingAcceptanceInput["scenarios"];
    const untrustedInput = {
      ...input,
      accessToken: "secret-value",
      customerName: "Example Person",
      scenarios: untrustedScenarios,
    } as StagingAcceptanceInput;

    const report = await runStagingAcceptance(untrustedInput);
    const markdown = renderStagingAcceptanceMarkdown(report);

    expect(markdown).not.toContain("customer@example.com");
    expect(markdown).not.toContain("0670123456");
    expect(markdown).not.toContain("secret-value");
    expect(markdown).not.toContain("Example Person");
    expect(report).not.toHaveProperty("accessToken");
    expect(report.scenarios[0]).not.toHaveProperty("customerEmail");
    expect(markdown).toContain("Dovadă furnizată");
  });

  test("CLI rejects invalid JSON without writing a report", async () => {
    const directory = await mkdtemp(join(tmpdir(), "staging-acceptance-"));
    const inputPath = join(directory, "evidence.json");
    const outputPath = join(directory, "report.md");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await writeFile(inputPath, "{invalid json", "utf8");

      await expect(runStagingAcceptanceCli([inputPath, outputPath])).resolves.toBe(1);

      expect(errorSpy).toHaveBeenCalledWith(
        "Invalid evidence JSON: input must contain valid JSON.",
      );
      await expect(readFile(outputPath, "utf8")).rejects.toThrow();
    } finally {
      errorSpy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
