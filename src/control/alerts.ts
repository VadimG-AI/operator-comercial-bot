import type { Pool } from "pg";

export type AlertInput = {
  code: string;
  severity: "warning" | "critical";
  entityType: string;
  entityId: string;
  details?: Record<string, unknown>;
};

export type RedactedAlert = Omit<AlertInput, "details"> & {
  status: "active" | "resolved";
  createdAt: Date;
};

export type AlertSink = { send(alert: RedactedAlert): Promise<void> };
export type AlertStore = {
  record(alert: RedactedAlert, dedupeMs: number): Promise<boolean>;
};

function alertKey(alert: Pick<RedactedAlert, "code" | "entityType" | "entityId">): string {
  return `${alert.code}:${alert.entityType}:${alert.entityId}`;
}

export function createMemoryAlertStore(): AlertStore {
  const state = new Map<string, { status: RedactedAlert["status"]; notifiedAt: Date }>();
  return {
    async record(alert, dedupeMs) {
      const key = alertKey(alert);
      const previous = state.get(key);
      if (previous?.status === alert.status) {
        if (alert.status === "resolved") return false;
        if (alert.createdAt.getTime() - previous.notifiedAt.getTime() < dedupeMs) return false;
      }
      state.set(key, { status: alert.status, notifiedAt: alert.createdAt });
      return true;
    },
  };
}

export function createPostgresAlertStore(pool: Pool): AlertStore {
  return {
    async record(alert, dedupeMs) {
      const key = alertKey(alert);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const found = await client.query<{ status: RedactedAlert["status"]; last_notified_at: Date }>(
          "SELECT status, last_notified_at FROM alert_state WHERE alert_key = $1 FOR UPDATE",
          [key],
        );
        const previous = found.rows[0];
        const duplicate =
          previous?.status === alert.status &&
          (alert.status === "resolved" ||
            alert.createdAt.getTime() - previous.last_notified_at.getTime() < dedupeMs);
        if (duplicate) {
          await client.query("COMMIT");
          return false;
        }
        await client.query(
          `INSERT INTO alert_state (alert_key, status, last_notified_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (alert_key) DO UPDATE SET
             status = EXCLUDED.status,
             last_notified_at = EXCLUDED.last_notified_at,
             updated_at = now()`,
          [key, alert.status, alert.createdAt],
        );
        await client.query(
          `INSERT INTO alert_events
             (alert_key, code, severity, entity_type, entity_id, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [key, alert.code, alert.severity, alert.entityType, alert.entityId, alert.status, alert.createdAt],
        );
        await client.query("COMMIT");
        return true;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export function createAlertService(options: {
  now?: () => Date;
  store: AlertStore;
  sinks: AlertSink[];
}) {
  const now = options.now ?? (() => new Date());
  async function emit(alert: RedactedAlert): Promise<"created" | "deduplicated"> {
    const created = await options.store.record(alert, 15 * 60 * 1_000);
    if (!created) return "deduplicated";
    await Promise.all(options.sinks.map((sink) => sink.send(alert)));
    return "created";
  }
  return {
    async raiseAlert(input: AlertInput) {
      return emit({
        code: input.code,
        severity: input.severity,
        entityType: input.entityType,
        entityId: input.entityId,
        status: "active",
        createdAt: now(),
      });
    },
    async resolveAlert(code: string, entityType: string, entityId: string) {
      return emit({
        code,
        severity: "warning",
        entityType,
        entityId,
        status: "resolved",
        createdAt: now(),
      });
    },
  };
}
