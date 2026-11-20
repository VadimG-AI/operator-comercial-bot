import { randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";

import {
  renderOwnerReviewDocument,
  renderOwnerReviewSection,
} from "../src/evaluation/renderOwnerReview.js";
import type { DialogueResult } from "../src/evaluation/runDialogue.js";

interface EvaluationReport {
  model: string;
  runId: string;
  results: DialogueResult[];
}

function option(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index < 0 ? undefined : process.argv[index + 1];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`missing_or_invalid:${name}`);
  }
  return value;
}

async function loadReport(path: string): Promise<EvaluationReport> {
  const report = JSON.parse(await readFile(resolve(path), "utf8")) as EvaluationReport;
  if (
    typeof report.model !== "string" ||
    typeof report.runId !== "string" ||
    !Array.isArray(report.results)
  ) {
    throw new Error(`invalid_evaluation_report:${path}`);
  }
  return report;
}

function sameCases(left: EvaluationReport, right: EvaluationReport): void {
  const leftIds = left.results.map((item) => item.caseData.id).sort();
  const rightIds = right.results.map((item) => item.caseData.id).sort();
  if (JSON.stringify(leftIds) !== JSON.stringify(rightIds)) {
    throw new Error("evaluation_case_sets_do_not_match");
  }
}

async function main(): Promise<void> {
  const leftPath = option("--left");
  const rightPath = option("--right");
  const runId = option("--run-id").replace(/[^a-zA-Z0-9._-]+/gu, "-");
  const [left, right] = await Promise.all([
    loadReport(leftPath),
    loadReport(rightPath),
  ]);
  sameCases(left, right);
  const rightById = new Map(
    right.results.map((result) => [result.caseData.id, result] as const),
  );
  const mapping: Array<{
    conversation: number;
    caseId: string;
    candidateA: string;
    candidateB: string;
  }> = [];
  const sections = left.results.map((leftResult, index) => {
    const rightResult = rightById.get(leftResult.caseData.id);
    if (rightResult === undefined) throw new Error(`missing_case:${leftResult.caseData.id}`);
    const swap = randomInt(2) === 1;
    const candidateA = swap ? rightResult : leftResult;
    const candidateB = swap ? leftResult : rightResult;
    mapping.push({
      conversation: index + 1,
      caseId: leftResult.caseData.id,
      candidateA: swap ? right.model : left.model,
      candidateB: swap ? left.model : right.model,
    });
    return renderOwnerReviewSection({
      conversation: index + 1,
      reference: leftResult,
      candidateA,
      candidateB,
    });
  });
  const directory = resolve("output");
  await mkdir(directory, { recursive: true });
  const reviewPath = resolve(directory, `offline-owner-review-${runId}.md`);
  const mappingPath = resolve(directory, `offline-owner-review-${runId}-mapping.json`);
  await writeFile(
    reviewPath,
    renderOwnerReviewDocument(sections),
    "utf8",
  );
  await writeFile(
    mappingPath,
    `${JSON.stringify(
      {
        warning: "Nu deschide înainte de finalizarea scorurilor proprietarului.",
        sources: [basename(leftPath), basename(rightPath)],
        mapping,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  process.stdout.write(`Owner review: ${reviewPath}\nHidden mapping: ${mappingPath}\n`);
}

await main();
