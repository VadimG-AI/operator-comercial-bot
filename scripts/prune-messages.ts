import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

import type { Pool } from "pg";

import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";

export type RetentionReport = { examined: number; pruned: number };

export function createMessageRetentionService(pool: Pool) {
  return {
    async pruneRawMessages(now: Date): Promise<RetentionReport> {
      const cutoff = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1_000);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const candidates = await client.query<{
          id: string;
          provider: string;
          provider_message_id: string | null;
          body: string | null;
          raw_payload: Record<string, unknown>;
          occurred_at: Date;
        }>(
          `SELECT id, provider, provider_message_id, body, raw_payload, occurred_at
           FROM messages
           WHERE occurred_at < $1
             AND (body IS NOT NULL OR raw_payload <> '{}'::jsonb)
           FOR UPDATE`,
          [cutoff],
        );
        let pruned = 0;
        for (const row of candidates.rows) {
          const fingerprint = createHash("sha256")
            .update(row.body ?? "", "utf8")
            .update("\0")
            .update(JSON.stringify(row.raw_payload), "utf8")
            .digest("hex");
          await client.query(
            `INSERT INTO message_retention_log
               (message_id, provider, provider_message_id, occurred_at, body_sha256, pruned_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (message_id) DO NOTHING`,
            [row.id, row.provider, row.provider_message_id, row.occurred_at, fingerprint, now],
          );
          const changed = await client.query(
            `UPDATE messages SET body = NULL, raw_payload = '{}'::jsonb
             WHERE id = $1 AND (body IS NOT NULL OR raw_payload <> '{}'::jsonb)`,
            [row.id],
          );
          pruned += changed.rowCount ?? 0;
        }
        await client.query("COMMIT");
        return { examined: candidates.rowCount ?? 0, pruned };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  try {
    const report = await createMessageRetentionService(pool).pruneRawMessages(new Date());
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } finally {
    await pool.end();
  }
}
