import type { Pool } from "pg";

export type RuntimeSwitchName = "AI_RASPUNDE" | "AI_INREGISTREAZA_COMENZI";

export type RuntimeSwitch = {
  name: RuntimeSwitchName;
  enabled: boolean;
  actor: string;
  updatedAt: Date;
};

export async function enforceInitialBootSafety(pool: Pool, actor: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const changed = await client.query<{ key: string; was_enabled: boolean }>(
      `UPDATE runtime_switches
       SET enabled = false, updated_by = $1, updated_at = now()
       WHERE key IN ('AI_RASPUNDE', 'AI_INREGISTREAZA_COMENZI')
       RETURNING key, enabled AS was_enabled`,
      [actor],
    );
    await client.query(
      `INSERT INTO audit_log
         (actor_type, actor_id, action, entity_type, entity_id, details)
       VALUES ('system', $1, 'initial_boot_safety_applied', 'runtime_switches', NULL, $2::jsonb)`,
      [actor, JSON.stringify({ forcedOff: changed.rows.map((row) => row.key) })],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function createRuntimeSwitchService(pool: Pool) {
  return {
    async getSwitch(name: RuntimeSwitchName): Promise<boolean> {
      const result = await pool.query<{ enabled: boolean }>(
        "SELECT enabled FROM runtime_switches WHERE key = $1",
        [name],
      );
      return result.rows[0]?.enabled ?? false;
    },

    async setSwitch(
      name: RuntimeSwitchName,
      enabled: boolean,
      actor: string,
      reason: string,
    ): Promise<RuntimeSwitch> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const updated = await client.query<{
          key: RuntimeSwitchName;
          enabled: boolean;
          updated_by: string;
          updated_at: Date;
        }>(
          `UPDATE runtime_switches
           SET enabled = $2, updated_by = $3, updated_at = now()
           WHERE key = $1
           RETURNING key, enabled, updated_by, updated_at`,
          [name, enabled, actor],
        );
        const row = updated.rows[0];
        if (row === undefined) throw new Error(`Unknown runtime switch: ${name}`);
        await client.query(
          `INSERT INTO audit_log
             (actor_type, actor_id, action, entity_type, entity_id, details)
           VALUES ('human', $1, 'runtime_switch_changed', 'runtime_switch', $2, $3::jsonb)`,
          [actor, name, JSON.stringify({ enabled, reason })],
        );
        await client.query("COMMIT");
        return {
          name: row.key,
          enabled: row.enabled,
          actor: row.updated_by,
          updatedAt: row.updated_at,
        };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
