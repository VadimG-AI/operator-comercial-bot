import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const STAGING_SCENARIO_IDS = [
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

export type StagingScenarioId = (typeof STAGING_SCENARIO_IDS)[number];
export type StagingScenarioStatus = "PASS" | "FAIL" | "NOT_RUN";

export interface StagingScenarioEvidenceInput {
  status?: StagingScenarioStatus;
  timestamp?: string;
  evidence?: string;
}

export interface StagingAcceptanceInput {
  generatedAt?: string;
  scenarios?: Partial<Record<StagingScenarioId, StagingScenarioEvidenceInput>>;
}

export type StagingAcceptanceScenario =
  | {
      id: StagingScenarioId;
      status: "NOT_RUN";
      timestamp: null;
      evidence: null;
    }
  | {
      id: StagingScenarioId;
      status: "PASS" | "FAIL";
      timestamp: string;
      evidence: string;
    };

export interface StagingAcceptanceReport {
  generatedAt: string;
  overallStatus: "PASS" | "FAIL";
  scenarios: StagingAcceptanceScenario[];
}

const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid evidence for ${field}: a timestamp is required.`);
  }

  const match = ISO_TIMESTAMP.exec(value);
  if (match === null) {
    throw new Error(`Invalid evidence for ${field}: timestamp must be ISO 8601.`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[10] === undefined ? 0 : Number(match[10]);
  const offsetMinute = match[11] === undefined ? 0 : Number(match[11]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  const maxDay = daysInMonth[month - 1];

  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    maxDay === undefined ||
    day < 1 ||
    day > maxDay ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59 ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new Error(`Invalid evidence for ${field}: timestamp is not a valid date-time.`);
  }

  return new Date(value).toISOString();
}

function normalizeEvidence(value: unknown, scenarioId: StagingScenarioId): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid evidence for ${scenarioId}: non-empty evidence is required.`);
  }
  return value.trim();
}

function notRunScenario(id: StagingScenarioId): StagingAcceptanceScenario {
  return { id, status: "NOT_RUN", timestamp: null, evidence: null };
}

function normalizeScenario(
  id: StagingScenarioId,
  candidate: unknown,
): StagingAcceptanceScenario {
  if (candidate === undefined) return notRunScenario(id);
  if (!isRecord(candidate)) {
    throw new Error(`Invalid evidence for ${id}: expected a scenario object.`);
  }

  const status = candidate.status;
  if (status === undefined || status === "NOT_RUN") return notRunScenario(id);
  if (status !== "PASS" && status !== "FAIL") {
    throw new Error(`Invalid evidence for ${id}: status must be PASS, FAIL, or NOT_RUN.`);
  }

  return {
    id,
    status,
    timestamp: normalizeTimestamp(candidate.timestamp, `${id} timestamp`),
    evidence: normalizeEvidence(candidate.evidence, id),
  };
}

export async function runStagingAcceptance(
  input: StagingAcceptanceInput,
): Promise<StagingAcceptanceReport> {
  if (!isRecord(input)) {
    throw new Error("Invalid evidence input: expected a JSON object.");
  }

  const generatedAt =
    input.generatedAt === undefined
      ? new Date().toISOString()
      : normalizeTimestamp(input.generatedAt, "generatedAt");
  const sourceScenarios = input.scenarios;
  if (sourceScenarios !== undefined && !isRecord(sourceScenarios)) {
    throw new Error("Invalid evidence input: scenarios must be an object.");
  }

  const scenarios = STAGING_SCENARIO_IDS.map((id) =>
    normalizeScenario(id, sourceScenarios?.[id]),
  );
  const overallStatus = scenarios.every((scenario) => scenario.status === "PASS")
    ? "PASS"
    : "FAIL";

  return { generatedAt, overallStatus, scenarios };
}

type MarkdownScenario = {
  status: StagingScenarioStatus;
  timestamp: string | null;
  evidenceProvided: boolean;
};

function markdownScenario(report: StagingAcceptanceReport, id: StagingScenarioId): MarkdownScenario {
  const candidate = Array.isArray(report.scenarios)
    ? report.scenarios.find((scenario) => isRecord(scenario) && scenario.id === id)
    : undefined;
  if (!isRecord(candidate)) {
    return { status: "NOT_RUN", timestamp: null, evidenceProvided: false };
  }
  if (candidate.status === "NOT_RUN") {
    return { status: "NOT_RUN", timestamp: null, evidenceProvided: false };
  }
  if (candidate.status !== "PASS" && candidate.status !== "FAIL") {
    return { status: "NOT_RUN", timestamp: null, evidenceProvided: false };
  }

  try {
    const timestamp = normalizeTimestamp(candidate.timestamp, `${id} timestamp`);
    const evidence = normalizeEvidence(candidate.evidence, id);
    return { status: candidate.status, timestamp, evidenceProvided: evidence.length > 0 };
  } catch {
    return { status: "NOT_RUN", timestamp: null, evidenceProvided: false };
  }
}

export function renderStagingAcceptanceMarkdown(report: StagingAcceptanceReport): string {
  const generatedAt = (() => {
    try {
      return normalizeTimestamp(report.generatedAt, "generatedAt");
    } catch {
      return "—";
    }
  })();
  const rows = STAGING_SCENARIO_IDS.map((id) => ({
    id,
    ...markdownScenario(report, id),
  }));
  const overallStatus = rows.every((scenario) => scenario.status === "PASS")
    ? "PASS"
    : "FAIL";
  const table = rows.map((scenario) => {
    const timestamp = scenario.timestamp === null ? "—" : `\`${scenario.timestamp}\``;
    const evidence = scenario.evidenceProvided ? "Dovadă furnizată" : "—";
    return `| \`${scenario.id}\` | ${scenario.status} | ${timestamp} | ${evidence} |`;
  });

  return [
    "# Raport de acceptare staging",
    "",
    `- Generat la (UTC): \`${generatedAt}\``,
    `- Rezultat general: **${overallStatus}**`,
    "",
    "Raportul indică doar dacă există o dovadă. Conținutul ei brut nu este redat aici pentru a evita expunerea datelor personale.",
    "",
    "| Scenariu | Status | Timestamp (UTC) | Dovadă |",
    "| --- | --- | --- | --- |",
    ...table,
    "",
  ].join("\n");
}

export async function runStagingAcceptanceCli(
  args: readonly string[] = process.argv.slice(2),
): Promise<number> {
  if (args.length !== 2 || args[0] === undefined || args[1] === undefined) {
    console.error("Usage: node dist/scripts/run-staging-acceptance.js <evidence.json> <report.md>");
    return 2;
  }

  const [inputPath, outputPath] = args;
  if (resolve(inputPath) === resolve(outputPath)) {
    console.error("Evidence input and Markdown output must use different paths.");
    return 2;
  }

  let inputText: string;
  try {
    inputText = await readFile(inputPath, "utf8");
  } catch {
    console.error("Unable to read evidence JSON file.");
    return 1;
  }

  let input: unknown;
  try {
    input = JSON.parse(inputText) as unknown;
  } catch {
    console.error("Invalid evidence JSON: input must contain valid JSON.");
    return 1;
  }

  let report: StagingAcceptanceReport;
  try {
    report = await runStagingAcceptance(input as StagingAcceptanceInput);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid staging evidence input.");
    return 1;
  }

  try {
    await writeFile(outputPath, renderStagingAcceptanceMarkdown(report), "utf8");
  } catch {
    console.error("Unable to write Markdown report file.");
    return 1;
  }

  if (report.overallStatus !== "PASS") {
    console.error("Staging acceptance is FAIL; the report was written.");
    return 1;
  }

  console.log("Staging acceptance report was written.");
  return 0;
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(resolve(entryPath)).href === import.meta.url) {
  runStagingAcceptanceCli().then((exitCode) => {
    process.exitCode = exitCode;
  });
}
