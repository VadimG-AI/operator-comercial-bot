import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, test } from "vitest";

const execFileAsync = promisify(execFile);

describe("offline evaluation CLI", () => {
  test("loads the explicitly supplied dialogue file before reserving paid calls", async () => {
    const command = process.execPath;
    const args = [
      "--import",
      "tsx",
      "scripts/evaluate-offline.ts",
      "--model",
      "gpt-6-luna",
      "--run-id",
      "real-12-preflight",
      "--case-file",
      "fixtures/dialogues/real-12.json",
      "--budget-usd",
      "0.000001",
      "--input-usd-per-million",
      "0.05",
      "--output-usd-per-million",
      "0.25",
    ];

    await expect(
      execFileAsync(command, args, {
        cwd: process.cwd(),
        env: { ...process.env, OPENAI_API_KEY: "preflight-not-a-real-key" },
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("budget_reservation_exceeded_before:REAL-01"),
    });
  });
});
