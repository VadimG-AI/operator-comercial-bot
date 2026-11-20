import argon2 from "argon2";
import type { Pool, PoolClient } from "pg";

import type { CrmPage, CrmRole, CrmSessionUser } from "../crm/permissions.js";
import { MAX_PASSWORD_LENGTH } from "../dashboard/auth.js";

/** Parola unui cont CRM: minimum 12 caractere; maximul e cel acceptat la autentificare, altfel contul nu s-ar mai putea loga. */
export const CRM_PASSWORD_MIN_LENGTH = 12;
export const CRM_DISPLAY_NAME_MAX_LENGTH = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidCrmPassword(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= CRM_PASSWORD_MIN_LENGTH &&
    value.length <= MAX_PASSWORD_LENGTH
  );
}

export type CrmUser = {
  id: string;
  username: string;
  displayName: string;
  role: CrmRole;
  page: CrmPage | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
  passwordChangedAt: Date;
};

/** Numai pentru autentificare: singurul loc unde hash-ul iese din depozit. */
export type CrmUserCredentials = CrmUser & { passwordHash: string };

/** Cine face modificarea, pentru `audit_log`: un om autentificat sau un script de administrare. */
export type CrmActor = { type: "human" | "system"; id: string };

export type CreateCrmUserInput = {
  username: string;
  displayName: string;
  role: CrmRole;
  page: CrmPage | null;
  password: string;
};

/** Evenimentele de autentificare scrise în jurnal; nu conțin niciodată parola sau hash-ul. */
export type CrmAuthEvent =
  | { outcome: "login"; user: CrmSessionUser; ip: string }
  | { outcome: "login_failed"; targetId: string | null; username: string | null; ip: string }
  | { outcome: "login_rate_limited"; ip: string };

export type CrmUserErrorCode = "username_taken" | "invalid_password";

export class CrmUserError extends Error {
  readonly code: CrmUserErrorCode;

  constructor(code: CrmUserErrorCode) {
    super(code);
    this.name = "CrmUserError";
    this.code = code;
  }
}

type CrmUserRow = {
  id: string;
  username: string;
  display_name: string;
  role: string;
  page: string | null;
  active: boolean;
  created_at: Date;
  updated_at: Date;
  password_changed_at: Date;
};

const USER_COLUMNS =
  "id, username, display_name, role, page, active, created_at, updated_at, password_changed_at";

function toUser(row: CrmUserRow): CrmUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role as CrmRole,
    page: row.page as CrmPage | null,
    active: row.active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    passwordChangedAt: row.password_changed_at,
  };
}

async function inTransaction<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Rândul din `audit_log` se scrie în aceeași tranzacție cu modificarea; `details` nu primește niciodată parola sau hash-ul. */
async function writeAudit(
  client: PoolClient,
  entry: { actor: CrmActor; action: string; entityId: string; details: Record<string, unknown> },
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, $3, 'crm_user', $4, $5::jsonb)`,
    [entry.actor.type, entry.actor.id, entry.action, entry.entityId, JSON.stringify(entry.details)],
  );
}

export function createCrmUserRepository(pool: Pool) {
  return {
    async createUser(input: CreateCrmUserInput, actor: CrmActor): Promise<CrmUser> {
      if (!isValidCrmPassword(input.password)) throw new CrmUserError("invalid_password");
      // Hash-ul se calculează înainte de tranzacție: conexiunea nu stă ocupată cât lucrează argon2.
      const passwordHash = await argon2.hash(input.password);
      return inTransaction(pool, async (client) => {
        let row: CrmUserRow;
        try {
          const inserted = await client.query<CrmUserRow>(
            `INSERT INTO crm_users (username, display_name, role, page, password_hash)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING ${USER_COLUMNS}`,
            [input.username, input.displayName, input.role, input.page, passwordHash],
          );
          row = inserted.rows[0]!;
        } catch (error) {
          if ((error as { code?: string }).code === "23505") throw new CrmUserError("username_taken");
          throw error;
        }
        await writeAudit(client, {
          actor,
          action: "crm_user_created",
          entityId: row.id,
          details: {
            username: row.username,
            displayName: row.display_name,
            role: row.role,
            page: row.page,
          },
        });
        return toUser(row);
      });
    },

    async findActiveByUsername(username: string): Promise<CrmUserCredentials | undefined> {
      const result = await pool.query<CrmUserRow & { password_hash: string }>(
        `SELECT ${USER_COLUMNS}, password_hash FROM crm_users WHERE username = $1 AND active`,
        [username],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : { ...toUser(row), passwordHash: row.password_hash };
    },

    /** Cont activ după `id`; fără hash. Folosit la fiecare cerere CRM, ca dezactivarea să se vadă imediat. */
    async findActiveById(id: string): Promise<CrmUser | undefined> {
      if (!UUID_PATTERN.test(id)) return undefined;
      const result = await pool.query<CrmUserRow>(
        `SELECT ${USER_COLUMNS} FROM crm_users WHERE id = $1 AND active`,
        [id],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : toUser(row);
    },

    /** `false` când contul nu există; parola nouă nu apare în jurnal. */
    async setPassword(id: string, password: string, actor: CrmActor): Promise<boolean> {
      if (!isValidCrmPassword(password)) throw new CrmUserError("invalid_password");
      if (!UUID_PATTERN.test(id)) return false;
      const passwordHash = await argon2.hash(password);
      return inTransaction(pool, async (client) => {
        const updated = await client.query<{ username: string }>(
          `UPDATE crm_users
           SET password_hash = $2, password_changed_at = now(), updated_at = now()
           WHERE id = $1
           RETURNING username`,
          [id, passwordHash],
        );
        const row = updated.rows[0];
        if (row === undefined) return false;
        await writeAudit(client, {
          actor,
          action: "crm_user_password_changed",
          entityId: id,
          details: { username: row.username },
        });
        return true;
      });
    },

    /** Contul după modificare, sau `undefined` când nu există. Nu scrie nimic dacă starea e deja cea cerută. */
    async setActive(id: string, active: boolean, actor: CrmActor): Promise<CrmUser | undefined> {
      if (!UUID_PATTERN.test(id)) return undefined;
      return inTransaction(pool, async (client) => {
        const current = await client.query<CrmUserRow>(
          `SELECT ${USER_COLUMNS} FROM crm_users WHERE id = $1 FOR UPDATE`,
          [id],
        );
        const before = current.rows[0];
        if (before === undefined) return undefined;
        if (before.active === active) return toUser(before);
        const updated = await client.query<CrmUserRow>(
          `UPDATE crm_users SET active = $2, updated_at = now()
           WHERE id = $1
           RETURNING ${USER_COLUMNS}`,
          [id, active],
        );
        const row = updated.rows[0]!;
        await writeAudit(client, {
          actor,
          action: active ? "crm_user_activated" : "crm_user_deactivated",
          entityId: id,
          details: { username: row.username, active },
        });
        return toUser(row);
      });
    },

    /** Toate conturile, fără hash. */
    async listUsers(): Promise<CrmUser[]> {
      const result = await pool.query<CrmUserRow>(
        `SELECT ${USER_COLUMNS} FROM crm_users ORDER BY username`,
      );
      return result.rows.map(toUser);
    },

    /** Autentificările reușite, eșuate și blocate de limită. Fără parolă, fără hash. */
    async recordAuthEvent(event: CrmAuthEvent): Promise<void> {
      const succeeded = event.outcome === "login";
      const details: Record<string, unknown> = { ip: event.ip };
      if (event.outcome === "login") {
        details.role = event.user.role;
        details.page = event.user.page;
      }
      if (event.outcome === "login_failed" && event.username !== null) {
        details.username = event.username;
      }
      await pool.query(
        `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, details)
         VALUES ($1, $2, $3, 'crm_user', $4, $5::jsonb)`,
        [
          succeeded ? "human" : "anonymous",
          event.outcome === "login" ? event.user.username : null,
          `crm_user_${event.outcome}`,
          event.outcome === "login"
            ? event.user.id
            : event.outcome === "login_failed"
              ? event.targetId
              : null,
          JSON.stringify(details),
        ],
      );
    },
  };
}

export type CrmUserRepository = ReturnType<typeof createCrmUserRepository>;
