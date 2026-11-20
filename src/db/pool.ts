import { Pool } from "pg";

export function createPool(databaseUrl: string): Pool {
  return new Pool({
    connectionString: databaseUrl,
    max: 10,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  });
}

/**
 * Verificarea pentru `/health/ready` (endpoint public): doar `SELECT 1`, fără scrieri.
 * Rezultatul (ok sau eroare) se refolosește `ttlMs`, iar cererile simultane împart aceeași interogare,
 * deci endpointul nu poate ocupa conexiunile din pool. O interogare care nu răspunde în
 * `probeTimeoutMs` se socotește eșec, ca să nu rămână blocată pentru toate cererile următoare.
 */
export function createReadinessProbe(
  pool: { query(sql: string): Promise<unknown> },
  options: { ttlMs?: number; probeTimeoutMs?: number; now?: () => number } = {},
): () => Promise<boolean> {
  const ttlMs = options.ttlMs ?? 5_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
  const now = options.now ?? (() => Date.now());
  let last: { ok: boolean; expiresAt: number } | undefined;
  let inFlight: Promise<boolean> | undefined;

  const probe = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), probeTimeoutMs);
      });
      return await Promise.race([pool.query("SELECT 1").then(() => true), timedOut]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  return async () => {
    if (last !== undefined && now() < last.expiresAt) return last.ok;
    inFlight ??= probe().then((ok) => {
      last = { ok, expiresAt: now() + ttlMs };
      inFlight = undefined;
      return ok;
    });
    return inFlight;
  };
}
