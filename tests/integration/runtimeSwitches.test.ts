import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import {
  createRuntimeSwitchService,
  enforceInitialBootSafety,
} from "../../src/control/runtimeSwitches.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);

beforeAll(async () => runMigrations(pool));
beforeEach(async () => {
  await pool.query("TRUNCATE TABLE audit_log");
  await pool.query("UPDATE runtime_switches SET enabled = false, updated_by = 'system'");
});
afterAll(async () => pool.end());

describe("runtime switches", () => {
  test("changes reply and order switches independently with immutable audit reason", async () => {
    const switches = createRuntimeSwitchService(pool);

    await switches.setSwitch("AI_RASPUNDE", true, "owner", "pilot Luna aprobat");

    await expect(switches.getSwitch("AI_RASPUNDE")).resolves.toBe(true);
    await expect(switches.getSwitch("AI_INREGISTREAZA_COMENZI")).resolves.toBe(false);
    const audit = await pool.query<{ action: string; details: { reason: string } }>(
      "SELECT action, details FROM audit_log ORDER BY created_at DESC LIMIT 1",
    );
    expect(audit.rows[0]).toEqual({
      action: "runtime_switch_changed",
      details: expect.objectContaining({ reason: "pilot Luna aprobat", enabled: true }),
    });
  });

  test("initial boot forces both business switches off and audits the gate", async () => {
    await pool.query(
      `UPDATE runtime_switches SET enabled = true
       WHERE key IN ('AI_RASPUNDE', 'AI_INREGISTREAZA_COMENZI')`,
    );
    await enforceInitialBootSafety(pool, "startup");
    const switches = await pool.query<{ key: string; enabled: boolean }>(
      `SELECT key, enabled FROM runtime_switches
       WHERE key IN ('AI_RASPUNDE', 'AI_INREGISTREAZA_COMENZI') ORDER BY key`,
    );
    expect(switches.rows.every((row) => row.enabled === false)).toBe(true);
    const audit = await pool.query<{ action: string }>(
      "SELECT action FROM audit_log ORDER BY created_at DESC LIMIT 1",
    );
    expect(audit.rows[0]?.action).toBe("initial_boot_safety_applied");
  });
});
