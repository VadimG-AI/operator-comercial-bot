import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import { loadConfig } from "../../src/config.js";
import { validateEnvironment } from "../../scripts/validate-environment.js";

const root = process.cwd();
const read = (name: string) => readFile(resolve(root, "infra", name), "utf8");

function parseEnv(source: string): Record<string, string> {
  return Object.fromEntries(
    source
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "" && !line.startsWith("#"))
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

describe("staging and production isolation", () => {
  test("uses distinct databases, volumes, provider ids, sheets, webhooks and credentials", async () => {
    const [stagingCompose, productionCompose, stagingEnv, productionEnv] = await Promise.all([
      read("compose.staging.yml"),
      read("compose.production.yml"),
      read("env.staging.example"),
      read("env.production.example"),
    ]);
    expect(stagingCompose).toContain("skin-look-ai-staging-postgres");
    expect(productionCompose).toContain("skin-look-ai-production-postgres");
    const staging = parseEnv(stagingEnv);
    const production = parseEnv(productionEnv);
    for (const key of [
      "DATABASE_URL",
      "PROVIDER_BOT_ID",
      "GOOGLE_SHEET_ID",
      "WEBHOOK_TOKEN",
      "POSTGRES_PASSWORD",
    ]) {
      expect(staging[key]).toBeTruthy();
      expect(production[key]).toBeTruthy();
      expect(staging[key]).not.toBe(production[key]);
    }
  });

  test("publishes only Caddy 80/443 and never exposes PostgreSQL", async () => {
    const base = await read("compose.base.yml");
    expect(base).toMatch(/caddy:[\s\S]*ports:[\s\S]*"80:80"[\s\S]*"443:443"/);
    const postgresBlock = base.split(/\n  postgres:/)[1]!.split(/\n  [a-z]/)[0]!;
    expect(postgresBlock).not.toContain("ports:");
  });

  test("gives only the worker outbound network access for shadow model calls", async () => {
    const base = await read("compose.base.yml");
    const workerBlock = base.split(/\n  worker:/)[1]!.split(/\n  postgres:/)[0]!;
    const apiBlock = base.split(/\n  api:/)[1]!.split(/\n  worker:/)[0]!;

    expect(workerBlock).toContain("networks: [internal, egress]");
    expect(apiBlock).toContain("networks: [internal]");
    expect(base).toMatch(/\n  internal:\s*\n    internal: true\s*\n  egress: \{\}/);
  });

  test("passes only the public domain setting to Caddy", async () => {
    const base = await read("compose.base.yml");
    const caddyBlock = base.split(/\n  caddy:/)[1]!.split(/\n  api:/)[0]!;
    expect(caddyBlock).toMatch(/environment:[\s\S]*APP_DOMAIN:\s*\$\{APP_DOMAIN\}/);
    expect(caddyBlock).not.toContain("env_file:");
  });

  test("runs encrypted PostgreSQL backups with the dedicated backup image", async () => {
    const [base, backupDockerfile] = await Promise.all([
      read("compose.base.yml"),
      read("Dockerfile.backup"),
    ]);
    const backupBlock = base.split(/\n  backup:/)[1]!.split(/\nnetworks:/)[0]!;
    expect(backupBlock).toContain("dockerfile: infra/Dockerfile.backup");
    expect(backupBlock).toContain("scripts/backup-postgres.sh");
    expect(backupBlock).toContain("BACKUP_PASSPHRASE_FILE=/run/secrets/backup-passphrase");
    expect(backupBlock).toContain("export BACKUP_DATABASE_ID=");
    expect(backupBlock).toContain("sleep 21600");
    expect(backupDockerfile).toContain("AS build");
    expect(backupDockerfile).toContain("RUN npm run build");
    expect(backupDockerfile).toContain("COPY --from=build /app/dist ./dist");
  });

  test("rotates Docker logs for every long-running service", async () => {
    const base = await read("compose.base.yml");
    expect(base).toContain('max-size: "10m"');
    expect(base).toContain('max-file: "5"');
    expect(base.match(/logging:\s*\*default-logging/g)).toHaveLength(5);
  });

  test("production rejects live mode on first boot", () => {
    const config = loadConfig({
      APP_MODE: "production",
      ENVIRONMENT_ID: "production",
      INITIAL_BOOT: "true",
      DATABASE_URL: "postgresql://app:secret@postgres:5432/skinlook_production",
      SEND_MODE: "live",
      PROVIDER_BOT_ID: "prod-bot",
      GOOGLE_SHEET_ID: "prod-sheet",
      WEBHOOK_TOKEN: "prod-webhook-token",
    });
    const report = validateEnvironment(config);
    expect(report.ok).toBe(false);
    expect(report.errors).toContain("Production cannot start in live mode on first boot");
  });

  test("only the worker requires Google credentials when order writing is statically enabled", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: "postgresql://app:secret@postgres:5432/skinlook_test",
      AI_INREGISTREAZA_COMENZI: "true",
    });

    expect(validateEnvironment(config).errors).toContain(
      "GOOGLE_SERVICE_ACCOUNT_FILE is required when AI_INREGISTREAZA_COMENZI=true",
    );
    expect(
      validateEnvironment(config, { requireOrderWriterCredentials: false }),
    ).toEqual({ ok: true, errors: [] });
  });
});
