import { randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { OpenAiResponsesClient } from "../src/ai/openAiClient.js";
import {
  buildEvaluationCases,
  type B02DialogueFixture,
  type CatalogFixture,
  type PolicyFixture,
} from "../src/evaluation/fixtureCases.js";
import {
  runDialogue,
  type DialogueCase,
  type DialogueResult,
} from "../src/evaluation/runDialogue.js";
import { scoreDialogue } from "../src/evaluation/scoreDialogue.js";

interface Arguments {
  model: string;
  runId: string;
  caseFile?: string;
  budgetUsd: number;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function positiveNumber(name: string): number {
  const value = Number(option(name));
  if (!Number.isFinite(value) || value <= 0) throw new Error(`missing_or_invalid:${name}`);
  return value;
}

function argumentsFromCli(): Arguments {
  const model = option("--model");
  if (model === undefined || model.trim().length === 0) {
    throw new Error("missing_or_invalid:--model");
  }
  const caseFile = option("--case-file");
  return {
    model,
    runId: safeRunId(option("--run-id") ?? model),
    ...(caseFile === undefined ? {} : { caseFile }),
    budgetUsd: positiveNumber("--budget-usd"),
    inputUsdPerMillion: positiveNumber("--input-usd-per-million"),
    outputUsdPerMillion: positiveNumber("--output-usd-per-million"),
  };
}

function safeRunId(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, "-");
  if (normalized.length === 0) throw new Error("missing_or_invalid:--run-id");
  return normalized;
}

async function loadJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(resolve(path), "utf8")) as T;
}

function estimatedInputTokenCeiling(caseData: DialogueCase): number {
  // One token cannot contain fewer than one UTF-8 byte; byte length is a safe ceiling.
  return Buffer.byteLength(JSON.stringify(caseData), "utf8") + 2_000;
}

function costUsd(
  inputTokens: number,
  outputTokens: number,
  args: Arguments,
): number {
  return (
    (inputTokens * args.inputUsdPerMillion +
      outputTokens * args.outputUsdPerMillion) /
    1_000_000
  );
}

function shuffled<T>(items: readonly T[]): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = randomInt(index + 1);
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

function blindMarkdown(results: readonly DialogueResult[]): string {
  const sections = shuffled(results).map((result, index) =>
    [
      `## Conversația ${index + 1}`,
      "",
      ...result.caseData.messages.map(
        (message) =>
          `- ${message.role === "customer" ? "Client" : "Asistent"}: ${message.text}`,
      ),
      `- Răspuns candidat: ${result.decision.replyText}`,
      "- Scor proprietar (1–5):",
      "- Observație:",
      "",
    ].join("\n"),
  );
  return ["# Evaluare oarbă conversații", "", ...sections].join("\n");
}

async function main(): Promise<void> {
  const args = argumentsFromCli();
  const apiKey = process.env.OPENAI_API_KEY;
  if (apiKey === undefined || apiKey.length === 0) throw new Error("OPENAI_API_KEY_required");
  const maxOutputTokens = 500;
  const extended = await loadJson<{ dialogues: DialogueCase[] }>(
    args.caseFile ?? "fixtures/dialogues/extended-20.json",
  );
  const b02 = args.caseFile === undefined
    ? await loadJson<{ dialogues: B02DialogueFixture[] }>(
        "fixtures/dialogues/b02-30.json",
      )
    : { dialogues: [] };
  const catalog = await loadJson<CatalogFixture>("fixtures/catalog/offers.json");
  const policies = await loadJson<PolicyFixture>("fixtures/catalog/policies.json");
  const cases = buildEvaluationCases(
    b02.dialogues,
    extended.dialogues,
    catalog,
    policies,
  );
  const client = new OpenAiResponsesClient(
    apiKey,
    args.model,
    "seller-v1-offline",
    maxOutputTokens,
    "low",
  );
  const results: DialogueResult[] = [];
  let measuredCostUsd = 0;
  for (const caseData of cases) {
    const reserved = costUsd(
      estimatedInputTokenCeiling(caseData),
      maxOutputTokens * 2,
      args,
    );
    if (measuredCostUsd + reserved > args.budgetUsd) {
      throw new Error(`budget_reservation_exceeded_before:${caseData.id}`);
    }
    const result = await runDialogue(caseData, client);
    results.push(result);
    measuredCostUsd += costUsd(
      result.decision.tokenUsage.inputTokens,
      result.decision.tokenUsage.outputTokens,
      args,
    );
  }
  const scores = results.map(scoreDialogue);
  const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const directory = resolve("output");
  await mkdir(directory, { recursive: true });
  await writeFile(
    resolve(directory, `offline-evaluation-${stamp}-${args.runId}.json`),
    `${JSON.stringify(
      {
        model: args.model,
        runId: args.runId,
        reasoningEffort: "low",
        promptVersion: "seller-v1-offline",
        budgetUsd: args.budgetUsd,
        measuredCostUsd,
        rates: {
          inputUsdPerMillion: args.inputUsdPerMillion,
          outputUsdPerMillion: args.outputUsdPerMillion,
        },
        results,
        scores,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    resolve(directory, `offline-owner-review-${stamp}-${args.runId}.md`),
    blindMarkdown(results),
    "utf8",
  );
  const hardFailures = scores.flatMap((score) => score.hardFailures).length;
  process.stdout.write(
    `Evaluated ${results.length} conversations; hard failures=${hardFailures}; cost=${measuredCostUsd.toFixed(6)} USD.\n`,
  );
}

await main();
