import argon2 from "argon2";

import {
  CRM_USERNAME_PATTERN,
  ENV_OWNER_ID,
  normalizeCrmUsername,
  type CrmSessionUser,
} from "../crm/permissions.js";
import type { CrmAuthEvent, CrmUserCredentials } from "../db/crmUserRepository.js";

/**
 * `user` apare numai când autentificatorul cunoaște conturile CRM (`createUserAuthenticator`);
 * autentificatorul simplu al ownerului din env îl omite.
 */
export type AuthResult =
  | { ok: true; actor: string; user?: CrmSessionUser }
  | { ok: false; rateLimited?: true };

export type AuthContext = {
  /** IP-ul clientului (`request.ip`). Fără el, încercarea intră în cheia comună „unknown”. */
  ip?: string;
};

export type OwnerAuthenticator = {
  authenticateOwner(
    username: string,
    password: string,
    context?: AuthContext,
  ): Promise<AuthResult>;
};

export const MAX_USERNAME_LENGTH = 100;
export const MAX_PASSWORD_LENGTH = 200;

const UNKNOWN_IP = "unknown";
const MAX_IP_KEY_LENGTH = 64;
const GLOBAL_KEY = "*";

/**
 * Fereastră glisantă de încercări, pe chei. Cheile pot veni de la atacator, deci memoria e mărginită:
 * `prune` șterge intrările expirate, iar peste `maxKeys` chei se elimină cea mai puțin recentă.
 */
export function createAttemptWindow(options: { windowMs: number; maxKeys: number }) {
  const { windowMs } = options;
  const maxKeys = Math.max(1, options.maxKeys);
  const attempts = new Map<string, number[]>();
  const inWindow = (timestamps: number[], at: number): number[] =>
    timestamps.filter((timestamp) => at - timestamp < windowMs);

  return {
    count(key: string, at: number): number {
      return inWindow(attempts.get(key) ?? [], at).length;
    },
    add(key: string, at: number): void {
      const existing = attempts.get(key);
      if (existing === undefined && attempts.size >= maxKeys) {
        const oldest = attempts.keys().next();
        if (!oldest.done) attempts.delete(oldest.value);
      }
      // Reinserarea la coadă ține cheile ordonate după ultima folosire.
      attempts.delete(key);
      attempts.set(key, [...inWindow(existing ?? [], at), at]);
    },
    clear(key: string): void {
      attempts.delete(key);
    },
    prune(at: number): void {
      for (const [key, timestamps] of attempts) {
        const fresh = inWindow(timestamps, at);
        if (fresh.length === 0) attempts.delete(key);
        else if (fresh.length !== timestamps.length) attempts.set(key, fresh);
      }
    },
    size(): number {
      return attempts.size;
    },
  };
}

export function createOwnerAuthenticator(options: {
  username: string;
  passwordHash: string;
  /** Încercări per username în fereastră. */
  maxFailures?: number;
  /** Încercări per IP în fereastră. */
  maxFailuresPerIp?: number;
  /** Încercări totale (toate IP-urile și toate username-urile) în fereastră. */
  maxGlobalAttempts?: number;
  /** Plafon de chei urmărite separat pentru username-uri și pentru IP-uri. */
  maxTrackedKeys?: number;
  windowMs?: number;
  now?: () => number;
}): OwnerAuthenticator {
  const maxFailures = options.maxFailures ?? 5;
  const maxFailuresPerIp = options.maxFailuresPerIp ?? 10;
  const maxGlobalAttempts = options.maxGlobalAttempts ?? 30;
  const maxTrackedKeys = options.maxTrackedKeys ?? 1000;
  const windowMs = options.windowMs ?? 15 * 60_000;
  const now = options.now ?? Date.now;
  const byUsername = createAttemptWindow({ windowMs, maxKeys: maxTrackedKeys });
  const byIp = createAttemptWindow({ windowMs, maxKeys: maxTrackedKeys });
  const overall = createAttemptWindow({ windowMs, maxKeys: 1 });

  return {
    async authenticateOwner(username, password, context) {
      const current = now();
      byUsername.prune(current);
      byIp.prune(current);
      overall.prune(current);

      const ip = (context?.ip ?? UNKNOWN_IP).slice(0, MAX_IP_KEY_LENGTH);
      const wellFormed =
        typeof username === "string" &&
        typeof password === "string" &&
        username.length <= MAX_USERNAME_LENGTH &&
        password.length <= MAX_PASSWORD_LENGTH;
      // Username-ul vine de la atacator: doar valorile scurte ajung ca cheie în hartă.
      const usernameKey = wellFormed ? username : undefined;

      if (
        overall.count(GLOBAL_KEY, current) >= maxGlobalAttempts ||
        byIp.count(ip, current) >= maxFailuresPerIp ||
        (usernameKey !== undefined && byUsername.count(usernameKey, current) >= maxFailures)
      ) {
        return { ok: false, rateLimited: true };
      }

      // Încercarea se numără ÎNAINTE de primul await. Verificarea și incrementarea rulează
      // sincron (fără await între ele), deci cererile paralele se numără toate.
      overall.add(GLOBAL_KEY, current);
      byIp.add(ip, current);
      if (usernameKey !== undefined) byUsername.add(usernameKey, current);

      if (!wellFormed) return { ok: false };

      const passwordOk = await argon2.verify(options.passwordHash, password);
      if (username !== options.username || !passwordOk) return { ok: false };

      byUsername.clear(username);
      byIp.clear(ip);
      return { ok: true, actor: options.username };
    },
  };
}

/** Ce are nevoie autentificatorul de la conturile CRM; `createCrmUserRepository` le oferă pe amândouă. */
export type CrmLoginStore = {
  findActiveByUsername(username: string): Promise<CrmUserCredentials | undefined>;
  recordAuthEvent(event: CrmAuthEvent): Promise<void>;
};

/** Încercările blocate de limită se jurnalizează cel mult o dată pe minut, ca un atac să nu umple `audit_log`. */
const RATE_LIMIT_AUDIT_INTERVAL_MS = 60_000;

/**
 * Autentificare pentru toate conturile CRM. Încearcă întâi ownerul din env (comparație exactă,
 * comportament neschimbat, rol `owner`), apoi conturile active din `crm_users`.
 *
 * Aceleași limite ca la `createOwnerAuthenticator` (per username, per IP, global), numărate
 * înainte de primul `await`, și o singură verificare argon2 pe încercare. Numele ownerului din env
 * e rezervat: nu se caută un cont CRM cu același nume. Fiecare încercare ajunge în `audit_log`,
 * fără parolă și fără hash.
 */
export function createUserAuthenticator(options: {
  owner: { username: string; passwordHash: string };
  users: CrmLoginStore;
  /** Încercări per username în fereastră. */
  maxFailures?: number;
  /** Încercări per IP în fereastră. */
  maxFailuresPerIp?: number;
  /** Încercări totale (toate IP-urile și toate username-urile) în fereastră. */
  maxGlobalAttempts?: number;
  /** Plafon de chei urmărite separat pentru username-uri și pentru IP-uri. */
  maxTrackedKeys?: number;
  windowMs?: number;
  now?: () => number;
}): OwnerAuthenticator {
  const maxFailures = options.maxFailures ?? 5;
  const maxFailuresPerIp = options.maxFailuresPerIp ?? 10;
  const maxGlobalAttempts = options.maxGlobalAttempts ?? 30;
  const maxTrackedKeys = options.maxTrackedKeys ?? 1000;
  const windowMs = options.windowMs ?? 15 * 60_000;
  const now = options.now ?? Date.now;
  const byUsername = createAttemptWindow({ windowMs, maxKeys: maxTrackedKeys });
  const byIp = createAttemptWindow({ windowMs, maxKeys: maxTrackedKeys });
  const overall = createAttemptWindow({ windowMs, maxKeys: 1 });
  const reservedKey = normalizeCrmUsername(options.owner.username);
  let lastRateLimitAuditAt: number | undefined;

  return {
    async authenticateOwner(username, password, context) {
      const current = now();
      byUsername.prune(current);
      byIp.prune(current);
      overall.prune(current);

      const ip = (context?.ip ?? UNKNOWN_IP).slice(0, MAX_IP_KEY_LENGTH);
      const wellFormed =
        typeof username === "string" &&
        typeof password === "string" &&
        username.length <= MAX_USERNAME_LENGTH &&
        password.length <= MAX_PASSWORD_LENGTH;
      // Cheia per username e forma normalizată: „Operator” și „Operator” sunt același cont, deci aceeași limită.
      const usernameKey = wellFormed ? normalizeCrmUsername(username) : undefined;

      if (
        overall.count(GLOBAL_KEY, current) >= maxGlobalAttempts ||
        byIp.count(ip, current) >= maxFailuresPerIp ||
        (usernameKey !== undefined && byUsername.count(usernameKey, current) >= maxFailures)
      ) {
        if (
          lastRateLimitAuditAt === undefined ||
          current - lastRateLimitAuditAt >= RATE_LIMIT_AUDIT_INTERVAL_MS
        ) {
          lastRateLimitAuditAt = current;
          await options.users.recordAuthEvent({ outcome: "login_rate_limited", ip });
        }
        return { ok: false, rateLimited: true };
      }

      // Încercarea se numără ÎNAINTE de primul await (verificarea și incrementarea rulează sincron),
      // deci cererile paralele se numără toate.
      overall.add(GLOBAL_KEY, current);
      byIp.add(ip, current);
      if (usernameKey !== undefined) byUsername.add(usernameKey, current);

      // În jurnal intră numai numele care arată a nume de cont (sau e chiar ownerul din env):
      // un text lung sau ciudat tastat în câmpul „utilizator” ar putea fi o parolă.
      const loggedUsername =
        usernameKey === undefined
          ? null
          : username === options.owner.username
            ? options.owner.username
            : CRM_USERNAME_PATTERN.test(usernameKey)
              ? usernameKey
              : null;
      const fail = async (targetId: string | null): Promise<AuthResult> => {
        await options.users.recordAuthEvent({
          outcome: "login_failed",
          targetId,
          username: loggedUsername,
          ip,
        });
        return { ok: false };
      };
      const succeed = async (user: CrmSessionUser): Promise<AuthResult> => {
        if (usernameKey !== undefined) byUsername.clear(usernameKey);
        byIp.clear(ip);
        await options.users.recordAuthEvent({ outcome: "login", user, ip });
        return { ok: true, actor: user.username, user };
      };

      if (usernameKey === undefined) return fail(null);

      // 1. Ownerul din env: comparația exactă de până acum.
      if (username === options.owner.username) {
        const ownerPasswordOk = await argon2.verify(options.owner.passwordHash, password);
        if (!ownerPasswordOk) return fail(ENV_OWNER_ID);
        return succeed({ id: ENV_OWNER_ID, username: options.owner.username, role: "owner", page: null });
      }

      // 2. Conturile CRM active. O singură verificare argon2 în orice caz: pentru un nume inexistent,
      // inactiv sau rezervat se verifică hash-ul ownerului și rezultatul se aruncă, ca timpul
      // răspunsului să nu arate ce nume există.
      const found =
        usernameKey === reservedKey ? undefined : await options.users.findActiveByUsername(usernameKey);
      const passwordOk = await argon2.verify(found?.passwordHash ?? options.owner.passwordHash, password);
      if (found === undefined || !passwordOk) return fail(found?.id ?? null);
      return succeed({ id: found.id, username: found.username, role: found.role, page: found.page });
    },
  };
}
