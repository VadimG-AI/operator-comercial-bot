import { pathToFileURL } from "node:url";

import { loadConfig, type AppConfig } from "../src/config.js";

export type ValidationReport = { ok: boolean; errors: string[] };

export function validateEnvironment(
  config: AppConfig,
  options: { requireOrderWriterCredentials?: boolean } = {},
): ValidationReport {
  const errors: string[] = [];
  if (config.mode === "production" && config.initialBoot && config.sendMode === "live") {
    errors.push("Production cannot start in live mode on first boot");
  }
  if (config.mode !== "development") {
    for (const [name, value] of [
      ["PROVIDER_BOT_ID", config.providerBotIds],
      ["GOOGLE_SHEET_ID", config.googleSheetId],
      ["WEBHOOK_TOKEN", config.webhookToken],
      ["SESSION_SECRET", config.sessionSecret],
      ["SESSION_SALT", config.sessionSalt],
      ["OWNER_USERNAME", config.ownerUsername],
      ["OWNER_PASSWORD_HASH", config.ownerPasswordHash],
    ] as const) {
      if (value === undefined) errors.push(`${name} is required outside development`);
    }
  }
  if (
    options.requireOrderWriterCredentials !== false &&
    config.aiRegistersOrders &&
    config.googleServiceAccountFile === undefined
  ) {
    errors.push(
      "GOOGLE_SERVICE_ACCOUNT_FILE is required when AI_INREGISTREAZA_COMENZI=true",
    );
  }
  return { ok: errors.length === 0, errors };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = validateEnvironment(loadConfig(process.env));
  if (!report.ok) {
    process.stderr.write(`${report.errors.join("\n")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("Environment validation passed\n");
  }
}
