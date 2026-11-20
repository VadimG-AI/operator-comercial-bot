import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import argon2 from "argon2";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { CrmUserCliError, runCrmUserCommand } from "../../scripts/crm-user.js";
import {
  CRM_ACTIONS,
  CRM_ROLES,
  ENV_OWNER_ID,
  listAllowedActions,
  type CrmPage,
  type CrmRole,
} from "../../src/crm/permissions.js";
import { createUserAuthenticator } from "../../src/dashboard/auth.js";
import {
  CrmUserError,
  createCrmUserRepository,
  type CrmActor,
} from "../../src/db/crmUserRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import { buildApp } from "../../src/http/app.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const users = createCrmUserRepository(pool);

const ADMIN: CrmActor = { type: "system", id: "crm-users-test" };
const ENV_OWNER = { username: "Owner-env", password: "parola-owner-env-12345" };

type Account = { username: string; displayName: string; role: CrmRole; page: CrmPage | null };

/** Câte un cont pentru fiecare rol; operatorul există pe ambele pagini. */
const ACCOUNTS: readonly Account[] = [
  { username: "owner-db", displayName: "Owner din baza de date", role: "owner", page: null },
  { username: "Manager", displayName: "Manager", role: "operator", page: "Skin Look" },
  { username: "diana", displayName: "Diana", role: "operator", page: "Online" },
  { username: "Operator", displayName: "Operator", role: "caller", page: null },
  { username: "victor", displayName: "Victor", role: "logistics", page: null },
  { username: "doina", displayName: "Doina", role: "content", page: null },
  { username: "contabil", displayName: "Contabilitate", role: "accounting", page: null },
];

const passwordOf = (username: string): string => `parola-${username}-12345`;

/** Parametri argon2 ieftini, doar pentru fixture-urile care nu testează hash-ul în sine (ca în loginRouteClientIp.test.ts). */
const FAST_HASH = { memoryCost: 1024, timeCost: 2, parallelism: 1 } as const;

let envOwnerHash = "";
const fixtureHashes = new Map<string, string>();

beforeAll(async () => {
  await runMigrations(pool);
  envOwnerHash = await argon2.hash(ENV_OWNER.password, FAST_HASH);
  for (const account of ACCOUNTS) {
    fixtureHashes.set(account.username, await argon2.hash(passwordOf(account.username), FAST_HASH));
  }
});

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE crm_users, audit_log");
});

afterAll(async () => {
  await pool.end();
});

async function createAccount(account: Account) {
  return users.createUser({ ...account, password: passwordOf(account.username) }, ADMIN);
}

/** Conturile din ACCOUNTS prin SQL direct, cu hash ieftin: pentru testele care nu verifică crearea în sine. */
async function insertFixtureAccounts() {
  for (const account of ACCOUNTS) {
    await pool.query(
      `INSERT INTO crm_users (username, display_name, role, page, password_hash)
       VALUES ($1, $2, $3, $4, $5)`,
      [account.username, account.displayName, account.role, account.page, fixtureHashes.get(account.username)],
    );
  }
}

async function createAllAccounts() {
  for (const account of ACCOUNTS) await createAccount(account);
}

async function auditRows() {
  const result = await pool.query<{
    actor_type: string;
    actor_id: string | null;
    action: string;
    entity_type: string;
    entity_id: string | null;
    details: Record<string, unknown>;
  }>(
    `SELECT actor_type, actor_id, action, entity_type, entity_id, details
     FROM audit_log WHERE entity_type = 'crm_user' ORDER BY created_at, action`,
  );
  return result.rows;
}

/** Jurnalul nu trebuie să conțină parole, hash-uri sau câmpuri de parolă. */
async function expectAuditWithoutSecrets(secrets: string[]) {
  const serialized = JSON.stringify(await auditRows());
  for (const secret of secrets) expect(serialized).not.toContain(secret);
  expect(serialized).not.toMatch(/argon2/i);
  expect(serialized.toLowerCase()).not.toContain("password_hash");
  expect(serialized.toLowerCase()).not.toContain("passwordhash");
}

function allPasswords(): string[] {
  return [ENV_OWNER.password, ...ACCOUNTS.map((account) => passwordOf(account.username))];
}

function makeAuthenticator(overrides: Partial<Parameters<typeof createUserAuthenticator>[0]> = {}) {
  return createUserAuthenticator({
    owner: { username: ENV_OWNER.username, passwordHash: envOwnerHash },
    users,
    maxFailures: 100,
    maxFailuresPerIp: 100,
    maxGlobalAttempts: 1000,
    ...overrides,
  });
}

describe("migrarea 030: CHECK-urile din crm_users", () => {
  async function insertRaw(
    overrides: { username?: string; displayName?: string; role?: string; page?: string | null } = {},
  ) {
    const row = {
      username: "Manager",
      displayName: "Manager",
      role: "operator",
      page: "Skin Look" as string | null,
      ...overrides,
    };
    return pool.query(
      `INSERT INTO crm_users (username, display_name, role, page, password_hash)
       VALUES ($1, $2, $3, $4, 'hash-de-test')`,
      [row.username, row.displayName, row.role, row.page],
    );
  }

  test("migrarea e înregistrată și valorile implicite sunt cele din plan", async () => {
    const registered = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM schema_migrations WHERE name = '030_crm_users.sql'",
    );
    expect(registered.rows[0]?.count).toBe(1);

    await insertRaw();
    const stored = await pool.query<{
      id: string;
      active: boolean;
      created_at: Date;
      updated_at: Date;
      password_changed_at: Date;
    }>("SELECT id, active, created_at, updated_at, password_changed_at FROM crm_users");
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(stored.rows[0]!.active).toBe(true);
    expect(stored.rows[0]!.created_at).toBeInstanceOf(Date);
    expect(stored.rows[0]!.updated_at).toBeInstanceOf(Date);
    expect(stored.rows[0]!.password_changed_at).toBeInstanceOf(Date);
  });

  test("migrarea se poate rula din nou fără eroare și fără să atingă conturile existente", async () => {
    await insertRaw({ username: "ramane", role: "caller", page: null });
    const migration = await readFile(resolve(process.cwd(), "db", "migrations", "030_crm_users.sql"), "utf8");

    await pool.query(migration);
    await pool.query(migration);
    await runMigrations(pool);

    const stored = await pool.query<{ username: string }>("SELECT username FROM crm_users");
    expect(stored.rows).toEqual([{ username: "ramane" }]);
    const registered = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM schema_migrations WHERE name = '030_crm_users.sql'",
    );
    expect(registered.rows[0]?.count).toBe(1);
  });

  test("operatorul fără pagină e respins", async () => {
    await expect(insertRaw({ role: "operator", page: null })).rejects.toMatchObject({
      code: "23514",
      constraint: "crm_users_page_matches_role_check",
    });
  });

  test("rolurile fără pagină proprie (content, owner, caller, logistics, accounting) cu pagină sunt respinse", async () => {
    for (const role of ["content", "owner", "caller", "logistics", "accounting"]) {
      await expect(insertRaw({ username: `cont-${role}`, role, page: "Skin Look" })).rejects.toMatchObject({
        code: "23514",
        constraint: "crm_users_page_matches_role_check",
      });
    }
  });

  test("pagina trebuie să fie Skin Look sau Online", async () => {
    await expect(insertRaw({ role: "operator", page: "Altceva" })).rejects.toMatchObject({
      code: "23514",
      constraint: "crm_users_page_check",
    });
    await expect(insertRaw({ role: "operator", page: "skin" })).rejects.toMatchObject({
      code: "23514",
    });
    // „Skin” e valoarea din foaie (coloana Pagina), nu cea din Data Core.
    await expect(insertRaw({ role: "operator", page: "Skin" })).rejects.toMatchObject({
      code: "23514",
      constraint: "crm_users_page_check",
    });
  });

  test("rolul trebuie să fie unul din cele șase", async () => {
    await expect(insertRaw({ role: "admin", page: null })).rejects.toMatchObject({
      code: "23514",
      constraint: "crm_users_role_check",
    });
  });

  test("username invalid e respins: majuscule, prea scurt, prea lung, caractere interzise, rând nou", async () => {
    const invalid = [
      "Operator",
      "ab",
      "",
      "a".repeat(51),
      "zi naida",
      "Operator!",
      "zina@ida",
      "ștefan",
      "Operator\n",
      "\tzinaida",
    ];
    for (const username of invalid) {
      await expect(insertRaw({ username, role: "caller", page: null })).rejects.toMatchObject({
        code: "23514",
        constraint: "crm_users_username_format_check",
      });
    }
    await expect(users.listUsers()).resolves.toEqual([]);
  });

  test("username valid: limitele 3 și 50, cifre și . _ -", async () => {
    for (const username of ["abc", "a".repeat(50), "x.y_z-9", "007"]) {
      await insertRaw({ username, role: "caller", page: null });
    }
    await expect(users.listUsers()).resolves.toHaveLength(4);
  });

  test("combinațiile rol/pagină permise sunt acceptate", async () => {
    await insertRaw({ username: "owner-ok", role: "owner", page: null });
    await insertRaw({ username: "op-skin", role: "operator", page: "Skin Look" });
    await insertRaw({ username: "op-online", role: "operator", page: "Online" });
    for (const role of ["caller", "logistics", "content", "accounting"]) {
      await insertRaw({ username: `ok-${role}`, role, page: null });
    }
    await expect(users.listUsers()).resolves.toHaveLength(7);
  });

  test("username duplicat e respins", async () => {
    await insertRaw({ username: "duplicat", role: "caller", page: null });
    await expect(insertRaw({ username: "duplicat", role: "content", page: null })).rejects.toMatchObject({
      code: "23505",
    });
  });
});

describe("depozitul de conturi", () => {
  test("creează câte un cont pentru fiecare rol, fără hash în rezultat, și parola e stocată doar ca hash argon2", async () => {
    for (const account of ACCOUNTS) {
      const created = await createAccount(account);
      expect(created).toMatchObject({
        username: account.username,
        displayName: account.displayName,
        role: account.role,
        page: account.page,
        active: true,
      });
      expect(Object.keys(created).sort()).toEqual(
        [
          "active",
          "createdAt",
          "displayName",
          "id",
          "page",
          "passwordChangedAt",
          "role",
          "updatedAt",
          "username",
        ].sort(),
      );
    }
    const roles = new Set((await users.listUsers()).map((user) => user.role));
    expect([...roles].sort()).toEqual([...CRM_ROLES].sort());

    const listed = await users.listUsers();
    expect(listed).toHaveLength(ACCOUNTS.length);
    expect(JSON.stringify(listed)).not.toMatch(/argon2|passwordHash|password_hash/i);

    const stored = await pool.query<{ username: string; password_hash: string }>(
      "SELECT username, password_hash FROM crm_users",
    );
    for (const row of stored.rows) {
      expect(row.password_hash).toMatch(/^\$argon2id\$/);
      expect(row.password_hash).not.toContain(passwordOf(row.username));
    }
  });

  test("fiecare creare scrie un rând în audit_log, fără parolă și fără hash", async () => {
    await createAllAccounts();

    const rows = await auditRows();
    expect(rows).toHaveLength(ACCOUNTS.length);
    for (const row of rows) {
      expect(row).toMatchObject({
        actor_type: "system",
        actor_id: "crm-users-test",
        action: "crm_user_created",
        entity_type: "crm_user",
      });
      expect(Object.keys(row.details).sort()).toEqual(["displayName", "page", "role", "username"]);
    }
    const created = await users.listUsers();
    expect(new Set(rows.map((row) => row.entity_id))).toEqual(new Set(created.map((user) => user.id)));
    await expectAuditWithoutSecrets(allPasswords());
  });

  test("un username deja folosit dă username_taken și nu lasă nimic în jurnal", async () => {
    await createAccount(ACCOUNTS[3]!);
    await expect(
      users.createUser({ ...ACCOUNTS[3]!, role: "content", password: "alta-parola-12345" }, ADMIN),
    ).rejects.toMatchObject({ name: "CrmUserError", code: "username_taken" });
    expect(await auditRows()).toHaveLength(1);
    await expect(users.listUsers()).resolves.toHaveLength(1);
  });

  test("o parolă prea scurtă sau prea lungă e respinsă înainte de orice scriere", async () => {
    for (const password of ["scurta", "a".repeat(11), "a".repeat(201)]) {
      await expect(
        users.createUser({ ...ACCOUNTS[3]!, password }, ADMIN),
      ).rejects.toBeInstanceOf(CrmUserError);
    }
    await expect(users.listUsers()).resolves.toEqual([]);
    expect(await auditRows()).toEqual([]);
    const created = await createAccount(ACCOUNTS[3]!);
    await expect(users.setPassword(created.id, "scurta", ADMIN)).rejects.toMatchObject({
      code: "invalid_password",
    });
  });

  test("scrierea și rândul din audit_log sunt în aceeași tranzacție", async () => {
    // Un pool a cărui conexiune refuză INSERT-ul în audit_log: nicio modificare nu trebuie să rămână.
    const brokenAuditPool = {
      connect: async () => {
        const client = await pool.connect();
        return new Proxy(client, {
          get(target, property) {
            if (property === "query") {
              return (text: unknown, ...rest: unknown[]) => {
                if (typeof text === "string" && text.includes("INSERT INTO audit_log")) {
                  return Promise.reject(new Error("audit indisponibil"));
                }
                return (target.query as (...args: unknown[]) => unknown)(text, ...rest);
              };
            }
            const value: unknown = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    } as unknown as Pool;
    const broken = createCrmUserRepository(brokenAuditPool);

    await expect(broken.createUser({ ...ACCOUNTS[3]!, password: passwordOf("Operator") }, ADMIN)).rejects.toThrow(
      "audit indisponibil",
    );
    await expect(users.listUsers()).resolves.toEqual([]);

    const created = await createAccount(ACCOUNTS[3]!);
    const before = await pool.query<{ password_hash: string }>(
      "SELECT password_hash FROM crm_users WHERE id = $1",
      [created.id],
    );
    await expect(broken.setPassword(created.id, "o-parola-noua-12345", ADMIN)).rejects.toThrow(
      "audit indisponibil",
    );
    await expect(broken.setActive(created.id, false, ADMIN)).rejects.toThrow("audit indisponibil");
    const after = await pool.query<{ password_hash: string; active: boolean }>(
      "SELECT password_hash, active FROM crm_users WHERE id = $1",
      [created.id],
    );
    expect(after.rows[0]).toEqual({ password_hash: before.rows[0]!.password_hash, active: true });
  });

  test("setPassword schimbă parola, actualizează password_changed_at și jurnalizează fără parolă", async () => {
    const created = await createAccount(ACCOUNTS[3]!);
    const newPassword = "parola-noua-pentru-Operator";

    await expect(users.setPassword(created.id, newPassword, { type: "human", id: "Owner-env" })).resolves.toBe(true);

    const authenticator = makeAuthenticator();
    await expect(authenticator.authenticateOwner("Operator", passwordOf("Operator"))).resolves.toEqual({ ok: false });
    await expect(authenticator.authenticateOwner("Operator", newPassword)).resolves.toMatchObject({ ok: true });
    const refreshed = (await users.listUsers())[0]!;
    expect(refreshed.passwordChangedAt.getTime()).toBeGreaterThan(created.passwordChangedAt.getTime());

    const changes = (await auditRows()).filter((row) => row.action === "crm_user_password_changed");
    expect(changes).toEqual([
      expect.objectContaining({
        actor_type: "human",
        actor_id: "Owner-env",
        entity_id: created.id,
        details: { username: "Operator" },
      }),
    ]);
    await expectAuditWithoutSecrets([...allPasswords(), newPassword]);
  });

  test("setPassword și setActive pe un cont inexistent sau cu id invalid nu fac nimic", async () => {
    for (const id of [randomUUID(), "nu-e-uuid", "", ENV_OWNER_ID]) {
      await expect(users.setPassword(id, "o-parola-noua-12345", ADMIN)).resolves.toBe(false);
      await expect(users.setActive(id, false, ADMIN)).resolves.toBeUndefined();
      await expect(users.findActiveById(id)).resolves.toBeUndefined();
    }
    expect(await auditRows()).toEqual([]);
  });

  test("setActive dezactivează și reactivează, jurnalizează doar schimbările reale", async () => {
    const created = await createAccount(ACCOUNTS[3]!);

    expect((await users.setActive(created.id, true, ADMIN))?.active).toBe(true);
    expect((await users.setActive(created.id, false, ADMIN))?.active).toBe(false);
    expect((await users.setActive(created.id, false, ADMIN))?.active).toBe(false);
    expect((await users.setActive(created.id, true, ADMIN))?.active).toBe(true);

    const actions = (await auditRows()).map((row) => row.action).sort();
    expect(actions).toEqual(["crm_user_activated", "crm_user_created", "crm_user_deactivated"]);
    await expect(users.findActiveByUsername("Operator")).resolves.toMatchObject({ id: created.id });
    await users.setActive(created.id, false, ADMIN);
    await expect(users.findActiveByUsername("Operator")).resolves.toBeUndefined();
    await expect(users.findActiveById(created.id)).resolves.toBeUndefined();
    // listUsers îl arată și inactiv.
    expect((await users.listUsers())[0]).toMatchObject({ username: "Operator", active: false });
  });

  test("findActiveByUsername întoarce hash-ul numai pentru autentificare, findActiveById nu", async () => {
    const created = await createAccount(ACCOUNTS[3]!);
    const withHash = await users.findActiveByUsername("Operator");
    expect(withHash?.passwordHash).toMatch(/^\$argon2id\$/);
    const byId = await users.findActiveById(created.id);
    expect(byId).toBeDefined();
    expect(Object.keys(byId!)).not.toContain("passwordHash");
  });
});

describe("autentificarea conturilor CRM", () => {
  test("fiecare rol se autentifică și primește rolul și pagina corecte", async () => {
    const created = new Map<string, string>();
    for (const account of ACCOUNTS) created.set(account.username, (await createAccount(account)).id);
    const authenticator = makeAuthenticator();

    for (const account of ACCOUNTS) {
      await expect(
        authenticator.authenticateOwner(account.username, passwordOf(account.username), { ip: "203.0.113.5" }),
      ).resolves.toEqual({
        ok: true,
        actor: account.username,
        user: {
          id: created.get(account.username),
          username: account.username,
          role: account.role,
          page: account.page,
        },
      });
    }
  });

  test("ownerul din env intră primul, cu rol owner și fără rând în crm_users", async () => {
    const authenticator = makeAuthenticator();
    await expect(
      authenticator.authenticateOwner(ENV_OWNER.username, ENV_OWNER.password, { ip: "203.0.113.6" }),
    ).resolves.toEqual({
      ok: true,
      actor: ENV_OWNER.username,
      user: { id: ENV_OWNER_ID, username: ENV_OWNER.username, role: "owner", page: null },
    });
    await expect(users.listUsers()).resolves.toEqual([]);
  });

  test("parolă greșită, cont inexistent sau câmpuri ciudate: respinse fără rateLimited", async () => {
    await createAccount(ACCOUNTS[3]!);
    const authenticator = makeAuthenticator();

    await expect(authenticator.authenticateOwner("Operator", "parola-gresita-1234")).resolves.toEqual({ ok: false });
    await expect(authenticator.authenticateOwner("nimeni", passwordOf("Operator"))).resolves.toEqual({ ok: false });
    await expect(authenticator.authenticateOwner(ENV_OWNER.username, "gresita-gresita-1")).resolves.toEqual({ ok: false });
    await expect(authenticator.authenticateOwner("", "")).resolves.toEqual({ ok: false });
    await expect(authenticator.authenticateOwner(123 as never, "x")).resolves.toEqual({ ok: false });
    await expect(authenticator.authenticateOwner("u".repeat(101), "x")).resolves.toEqual({ ok: false });
  });

  test("numele se potrivește fără deosebire de majuscule și spații la capete, ownerul din env rămâne exact", async () => {
    await createAccount(ACCOUNTS[3]!);
    const authenticator = makeAuthenticator();

    await expect(authenticator.authenticateOwner("  Operator ", passwordOf("Operator"))).resolves.toMatchObject({
      ok: true,
      user: { username: "Operator" },
    });
    // Ownerul din env: comparația exactă de până acum.
    await expect(
      authenticator.authenticateOwner(ENV_OWNER.username.toUpperCase(), ENV_OWNER.password),
    ).resolves.toEqual({ ok: false });
  });

  test("numele ownerului din env e rezervat: un cont CRM cu același nume nu poate intra", async () => {
    await users.createUser(
      { username: ENV_OWNER.username, displayName: "Impostor", role: "caller", page: null, password: "parola-impostor-12345" },
      ADMIN,
    );
    const authenticator = makeAuthenticator();

    for (const typed of [ENV_OWNER.username, ENV_OWNER.username.toUpperCase()]) {
      await expect(authenticator.authenticateOwner(typed, "parola-impostor-12345")).resolves.toEqual({ ok: false });
    }
    // Ownerul din env intră în continuare, ca owner.
    await expect(authenticator.authenticateOwner(ENV_OWNER.username, ENV_OWNER.password)).resolves.toMatchObject({
      ok: true,
      user: { id: ENV_OWNER_ID, role: "owner" },
    });
  });

  test("contul dezactivat nu intră, cel reactivat intră", async () => {
    const created = await createAccount(ACCOUNTS[3]!);
    const authenticator = makeAuthenticator();
    await expect(authenticator.authenticateOwner("Operator", passwordOf("Operator"))).resolves.toMatchObject({ ok: true });

    await users.setActive(created.id, false, ADMIN);
    await expect(authenticator.authenticateOwner("Operator", passwordOf("Operator"))).resolves.toEqual({ ok: false });

    await users.setActive(created.id, true, ADMIN);
    await expect(authenticator.authenticateOwner("Operator", passwordOf("Operator"))).resolves.toMatchObject({ ok: true });
  });

  test("o singură verificare argon2 pe încercare, inclusiv pentru un nume inexistent sau inactiv", async () => {
    const created = await createAccount(ACCOUNTS[3]!);
    await users.setActive(created.id, false, ADMIN);
    const authenticator = makeAuthenticator();
    const verify = vi.spyOn(argon2, "verify");
    try {
      await authenticator.authenticateOwner("nimeni", "orice-parola-12345");
      await authenticator.authenticateOwner("Operator", passwordOf("Operator"));
      await authenticator.authenticateOwner(ENV_OWNER.username, "gresita-gresita-1");
      expect(verify).toHaveBeenCalledTimes(3);
      // Intrările malformate nu ajung la argon2.
      await authenticator.authenticateOwner("u".repeat(101), "x");
      await authenticator.authenticateOwner(7 as never, "x");
      expect(verify).toHaveBeenCalledTimes(3);
    } finally {
      verify.mockRestore();
    }
  });

  test("limita per username: după pragul de eșecuri blochează și parola corectă, alt cont nu e atins", async () => {
    await createAccount(ACCOUNTS[3]!);
    await createAccount(ACCOUNTS[4]!);
    const authenticator = makeAuthenticator({ maxFailures: 3 });

    for (const typed of ["Operator", "Operator", "Operator"]) {
      await expect(authenticator.authenticateOwner(typed, "parola-gresita-1234")).resolves.toEqual({ ok: false });
    }
    // Variantele de scriere împart aceeași limită.
    await expect(authenticator.authenticateOwner("Operator", passwordOf("Operator"))).resolves.toEqual({
      ok: false,
      rateLimited: true,
    });
    await expect(authenticator.authenticateOwner("victor", passwordOf("victor"))).resolves.toMatchObject({ ok: true });
  });

  test("limita per IP: același IP blocat indiferent de nume, alt IP neatins", async () => {
    await createAccount(ACCOUNTS[3]!);
    const authenticator = makeAuthenticator({ maxFailuresPerIp: 3 });

    for (const name of ["a1", "b2", "c3"]) {
      await expect(authenticator.authenticateOwner(name, "parola-gresita-1234", { ip: "203.0.113.9" })).resolves.toEqual({
        ok: false,
      });
    }
    await expect(
      authenticator.authenticateOwner("Operator", passwordOf("Operator"), { ip: "203.0.113.9" }),
    ).resolves.toEqual({ ok: false, rateLimited: true });
    await expect(
      authenticator.authenticateOwner("Operator", passwordOf("Operator"), { ip: "203.0.113.10" }),
    ).resolves.toMatchObject({ ok: true });
  });

  test("limita globală oprește orice încercare, de la orice IP", async () => {
    await createAccount(ACCOUNTS[3]!);
    const authenticator = makeAuthenticator({ maxGlobalAttempts: 3 });

    for (let index = 0; index < 3; index += 1) {
      await expect(
        authenticator.authenticateOwner(`nimeni-${index}`, "parola-gresita-1234", { ip: `203.0.113.${20 + index}` }),
      ).resolves.toEqual({ ok: false });
    }
    await expect(
      authenticator.authenticateOwner("Operator", passwordOf("Operator"), { ip: "198.51.100.77" }),
    ).resolves.toEqual({ ok: false, rateLimited: true });
  });

  test("limita se aplică și ownerului din env, iar o autentificare reușită resetează contoarele", async () => {
    const authenticator = makeAuthenticator({ maxFailures: 3, maxFailuresPerIp: 3 });
    const context = { ip: "203.0.113.30" };

    await expect(authenticator.authenticateOwner(ENV_OWNER.username, "gresita-gresita-1", context)).resolves.toEqual({ ok: false });
    await expect(authenticator.authenticateOwner(ENV_OWNER.username, "gresita-gresita-1", context)).resolves.toEqual({ ok: false });
    await expect(authenticator.authenticateOwner(ENV_OWNER.username, ENV_OWNER.password, context)).resolves.toMatchObject({ ok: true });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(authenticator.authenticateOwner(ENV_OWNER.username, "gresita-gresita-1", context)).resolves.toEqual({ ok: false });
    }
    await expect(authenticator.authenticateOwner(ENV_OWNER.username, ENV_OWNER.password, context)).resolves.toEqual({
      ok: false,
      rateLimited: true,
    });
  });

  test("limitele expiră odată cu fereastra", async () => {
    await createAccount(ACCOUNTS[3]!);
    let time = 0;
    const authenticator = makeAuthenticator({ maxFailures: 1, windowMs: 1_000, now: () => time });

    await expect(authenticator.authenticateOwner("Operator", "parola-gresita-1234")).resolves.toEqual({ ok: false });
    time = 500;
    await expect(authenticator.authenticateOwner("Operator", passwordOf("Operator"))).resolves.toEqual({
      ok: false,
      rateLimited: true,
    });
    time = 1_000;
    await expect(authenticator.authenticateOwner("Operator", passwordOf("Operator"))).resolves.toMatchObject({ ok: true });
  });
});

describe("jurnalul autentificărilor", () => {
  test("login reușit, eșuat și blocat ajung în audit_log, fără parolă și fără hash", async () => {
    const Operator = await createAccount(ACCOUNTS[3]!);
    let time = 1_000_000;
    const authenticator = makeAuthenticator({ maxFailures: 2, now: () => time });
    const context = { ip: "203.0.113.50" };

    await authenticator.authenticateOwner("Operator", passwordOf("Operator"), context);
    await authenticator.authenticateOwner("Operator", "parola-gresita-1234", context);
    await authenticator.authenticateOwner("Operator", "parola-gresita-5678", context);
    // Pragul de 2 eșecuri e atins: următoarele încercări sunt blocate; jurnalul ține un singur rând pe minut.
    await authenticator.authenticateOwner("Operator", passwordOf("Operator"), context);
    await authenticator.authenticateOwner("Operator", passwordOf("Operator"), context);
    time += 61_000;
    await authenticator.authenticateOwner("Operator", passwordOf("Operator"), context);
    await authenticator.authenticateOwner(ENV_OWNER.username, ENV_OWNER.password, { ip: "203.0.113.51" });
    await authenticator.authenticateOwner("nimeni", "parola-gresita-1234", { ip: "203.0.113.52" });
    await authenticator.authenticateOwner("Parola Tastata In Campul Gresit 123!", "x", { ip: "203.0.113.53" });

    const rows = (await auditRows()).filter((row) => row.action.startsWith("crm_user_login"));
    const by = (action: string) => rows.filter((row) => row.action === action);

    expect(by("crm_user_login")).toEqual([
      expect.objectContaining({
        actor_type: "human",
        actor_id: "Operator",
        entity_id: Operator.id,
        details: { ip: "203.0.113.50", role: "caller", page: null },
      }),
      expect.objectContaining({
        actor_type: "human",
        actor_id: ENV_OWNER.username,
        entity_id: ENV_OWNER_ID,
        details: { ip: "203.0.113.51", role: "owner", page: null },
      }),
    ]);
    const failed = by("crm_user_login_failed");
    expect(failed).toHaveLength(4);
    expect(failed.filter((row) => row.entity_id === Operator.id)).toHaveLength(2);
    expect(failed).toContainEqual(
      expect.objectContaining({
        actor_type: "anonymous",
        actor_id: null,
        entity_id: null,
        details: { ip: "203.0.113.52", username: "nimeni" },
      }),
    );
    // Un text care nu arată a nume de cont nu se salvează (ar putea fi o parolă).
    expect(failed).toContainEqual(
      expect.objectContaining({ entity_id: null, details: { ip: "203.0.113.53" } }),
    );
    expect(by("crm_user_login_rate_limited")).toHaveLength(2);
    for (const row of by("crm_user_login_rate_limited")) {
      expect(row).toMatchObject({ actor_type: "anonymous", actor_id: null, entity_id: null });
      expect(row.details).toEqual({ ip: "203.0.113.50" });
    }
    await expectAuditWithoutSecrets([
      ...allPasswords(),
      "parola-gresita-1234",
      "parola-gresita-5678",
      "Parola Tastata In Campul Gresit 123!",
    ]);
  });
});

describe("sesiunea și rutele CRM", () => {
  // Cheia de sesiune se derivă greu (crypto_pwhash) la fiecare `buildApp`, deci testele împart o singură aplicație.
  // Limitele de autentificare ale ei sunt largi; testul de 429 își face aplicația lui.
  const extraApps: FastifyInstance[] = [];
  let sharedApp: FastifyInstance;

  function buildTestApp(
    authOverrides: Partial<Parameters<typeof createUserAuthenticator>[0]> = {},
  ): FastifyInstance {
    return buildApp({
      readiness: async () => true,
      dashboard: {
        auth: makeAuthenticator(authOverrides),
        sessionSecret: "0123456789abcdef0123456789abcdef0123456789abcdef",
        sessionSalt: "skin-look-test!!",
        production: false,
        views: {
          buildSystemStatus: vi.fn(async () => ({
            providerStatus: "test",
            queuedJobs: 0,
            openOrders: 0,
            openExceptions: 0,
            openAiCost: "0 USD",
            sendPulseUtilization: "0%",
            backupAge: "test",
            switches: { AI_RASPUNDE: false, AI_INREGISTREAZA_COMENZI: false },
          })),
        },
        switches: { getSwitch: vi.fn(), setSwitch: vi.fn() },
        conversations: { takeover: vi.fn(), resume: vi.fn(), approveReply: vi.fn() },
        orderApprovals: { approveOrder: vi.fn() },
        crmUsers: users,
      } as never,
    });
  }

  beforeAll(async () => {
    sharedApp = buildTestApp();
    await sharedApp.ready();
  });

  afterAll(async () => {
    await sharedApp.close();
  });

  afterEach(async () => {
    await Promise.all(extraApps.splice(0).map((extra) => extra.close()));
  });

  const startApp = (): FastifyInstance => sharedApp;

  type Session = { cookie: string; token: string };

  /** Autentificare prin HTTP (CSRF + cookie), apoi un token CSRF nou pentru cererile POST. */
  async function loginAs(
    app: FastifyInstance,
    username: string,
    password: string,
    previous?: Session,
  ): Promise<Session & { status: number }> {
    let cookie = previous?.cookie;
    let token = previous?.token;
    if (cookie === undefined || token === undefined) {
      const csrf = await app.inject({ method: "GET", url: "/auth/csrf" });
      cookie = String(csrf.headers["set-cookie"]).split(";", 1)[0]!;
      token = csrf.json<{ csrfToken: string }>().csrfToken;
    }
    const response = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { cookie, "x-csrf-token": token },
      payload: { username, password },
    });
    if (response.statusCode !== 200) return { status: response.statusCode, cookie, token };
    const sessionCookie = String(response.headers["set-cookie"]).split(";", 1)[0]!;
    const fresh = await app.inject({ method: "GET", url: "/auth/csrf", headers: { cookie: sessionCookie } });
    return {
      status: 200,
      cookie:
        fresh.headers["set-cookie"] === undefined
          ? sessionCookie
          : String(fresh.headers["set-cookie"]).split(";", 1)[0]!,
      token: fresh.json<{ csrfToken: string }>().csrfToken,
    };
  }

  async function loginOk(app: FastifyInstance, username: string, password: string): Promise<Session> {
    const session = await loginAs(app, username, password);
    expect(session.status).toBe(200);
    return session;
  }

  const get = (app: FastifyInstance, url: string, session?: Session) =>
    app.inject({ method: "GET", url, ...(session === undefined ? {} : { headers: { cookie: session.cookie } }) });
  const post = (app: FastifyInstance, url: string, session: Session, payload?: unknown) =>
    app.inject({
      method: "POST",
      url,
      headers: { cookie: session.cookie, "x-csrf-token": session.token },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });

  test("/crm/me: fiecare rol își vede contul și acțiunile permise; fără sesiune e 401", async () => {
    await insertFixtureAccounts();
    const app = startApp();

    expect((await get(app, "/crm/me")).statusCode).toBe(401);
    expect((await get(app, "/crm/me")).json()).toEqual({ status: "unauthorized" });

    const expectedActions: Record<string, string[]> = {
      content: ["order.view"],
      accounting: ["order.view", "payment.view", "report.accounting_writeoff", "export.csv"],
    };
    for (const account of ACCOUNTS) {
      const session = await loginOk(app, account.username, passwordOf(account.username));
      const me = await get(app, "/crm/me", session);
      expect(me.statusCode).toBe(200);
      const body = me.json<{ user: Record<string, unknown>; actions: string[] }>();
      expect(body.user).toEqual({
        id: expect.any(String),
        username: account.username,
        role: account.role,
        page: account.page,
      });
      expect(body.actions).toEqual(listAllowedActions({ role: account.role, page: account.page, active: true }));
      if (expectedActions[account.role] !== undefined) {
        expect(body.actions.slice().sort()).toEqual(expectedActions[account.role]!.slice().sort());
      }
      expect(JSON.stringify(body)).not.toMatch(/argon2|passwordHash|password_hash/i);
    }
  });

  test("/crm/me pentru ownerul din env: rol owner și toate acțiunile", async () => {
    const app = startApp();
    const session = await loginOk(app, ENV_OWNER.username, ENV_OWNER.password);

    const me = await get(app, "/crm/me", session);
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({
      user: { id: ENV_OWNER_ID, username: ENV_OWNER.username, role: "owner", page: null },
      actions: [...CRM_ACTIONS],
    });
  });

  test("operatorul vede în /crm/me acțiunile paginii lui, inclusiv căutarea după telefon", async () => {
    await insertFixtureAccounts();
    const app = startApp();
    const session = await loginOk(app, "diana", passwordOf("diana"));

    const body = (await get(app, "/crm/me", session)).json<{ user: { page: string }; actions: string[] }>();
    expect(body.user.page).toBe("Online");
    expect(body.actions).toEqual(
      expect.arrayContaining(["order.create", "order.edit", "customer.search_phone", "delivery.set_courier"]),
    );
    expect(body.actions).not.toContain("payment.edit");
    expect(body.actions).not.toContain("users.manage");
  });

  test("rutele vânzătorului: numai ownerul din env; ownerul din baza de date are doar CRM-ul", async () => {
    await insertFixtureAccounts();
    const app = startApp();

    expect((await get(app, "/api/status")).statusCode).toBe(401);
    for (const account of ACCOUNTS.filter((value) => value.role !== "owner")) {
      const session = await loginOk(app, account.username, passwordOf(account.username));
      for (const url of ["/api/status", "/api/orders/pending", "/api/replies/pending", "/api/operator-handoffs"]) {
        expect((await get(app, url, session)).statusCode, `${account.role} ${url}`).toBe(401);
      }
      const dashboard = await get(app, "/", session);
      expect(dashboard.statusCode).toBe(302);
      expect(dashboard.headers.location).toBe("/auth/login");
      expect((await get(app, "/crm/me", session)).statusCode).toBe(200);
    }

    const envOwner = await loginOk(app, ENV_OWNER.username, ENV_OWNER.password);
    expect((await get(app, "/api/status", envOwner)).statusCode).toBe(200);
    const dbOwner = await loginOk(app, "owner-db", passwordOf("owner-db"));
    expect((await get(app, "/api/status", dbOwner)).statusCode).toBe(401);
    expect((await get(app, "/crm/users", dbOwner)).statusCode).toBe(200);
  });

  test("o autentificare ulterioară cu alt rol, în același browser, șterge drepturile de owner din sesiune", async () => {
    await insertFixtureAccounts();
    const app = startApp();
    const ownerSession = await loginOk(app, ENV_OWNER.username, ENV_OWNER.password);
    expect((await get(app, "/api/status", ownerSession)).statusCode).toBe(200);

    const operator = await loginAs(app, "Manager", passwordOf("Manager"), ownerSession);

    expect(operator.status).toBe(200);
    expect((await get(app, "/api/status", operator)).statusCode).toBe(401);
    expect((await get(app, "/crm/me", operator)).json()).toMatchObject({ user: { role: "operator" } });
  });

  test("logout șterge sesiunea cu ambele chei", async () => {
    const app = startApp();
    const session = await loginOk(app, ENV_OWNER.username, ENV_OWNER.password);
    expect((await get(app, "/crm/me", session)).statusCode).toBe(200);

    const logout = await post(app, "/auth/logout", session);

    expect(logout.statusCode).toBe(200);
    expect(String(logout.headers["set-cookie"])).toMatch(/__Host-skin_session=;/);
    expect(String(logout.headers["set-cookie"])).toMatch(/Max-Age=0/i);
  });

  test("parola greșită pe HTTP dă 401, iar după prag 429", async () => {
    await insertFixtureAccounts();
    const app = buildTestApp({ maxFailures: 2 });
    extraApps.push(app);

    const first = await loginAs(app, "Operator", "parola-gresita-1234");
    expect(first.status).toBe(401);
    expect((await app.inject({ method: "GET", url: "/crm/me" })).statusCode).toBe(401);
    const second = await loginAs(app, "Operator", "parola-gresita-1234", first);
    expect(second.status).toBe(401);
    const blocked = await loginAs(app, "Operator", passwordOf("Operator"), first);
    expect(blocked.status).toBe(429);
  });

  test("ownerul poate lista conturile, fără hash în răspuns", async () => {
    await insertFixtureAccounts();
    const app = startApp();
    const owner = await loginOk(app, ENV_OWNER.username, ENV_OWNER.password);

    const listed = await get(app, "/crm/users", owner);

    expect(listed.statusCode).toBe(200);
    const body = listed.json<{ users: Array<Record<string, unknown>> }>();
    expect(body.users.map((user) => user.username)).toEqual([...ACCOUNTS.map((a) => a.username)].sort());
    expect(JSON.stringify(body)).not.toMatch(/argon2|password_hash|passwordHash/i);
    for (const user of body.users) {
      expect(Object.keys(user).sort()).toEqual(
        ["active", "createdAt", "displayName", "id", "page", "passwordChangedAt", "role", "updatedAt", "username"].sort(),
      );
    }
  });

  test("operatorul și toate celelalte roluri non-owner primesc 403 pe /crm/users", async () => {
    await insertFixtureAccounts();
    const app = startApp();
    const victim = (await users.listUsers()).find((user) => user.username === "doina")!;

    for (const account of ACCOUNTS.filter((value) => value.role !== "owner")) {
      const session = await loginOk(app, account.username, passwordOf(account.username));
      const label = `${account.role}/${account.username}`;
      expect((await get(app, "/crm/users", session)).statusCode, `GET ${label}`).toBe(403);
      expect(
        (
          await post(app, "/crm/users", session, {
            username: "intrus",
            displayName: "Intrus",
            role: "owner",
            password: "parola-intrus-12345",
          })
        ).statusCode,
        `POST create ${label}`,
      ).toBe(403);
      expect(
        (await post(app, `/crm/users/${victim.id}/password`, session, { password: "parola-furata-12345" })).statusCode,
        `POST password ${label}`,
      ).toBe(403);
      expect(
        (await post(app, `/crm/users/${victim.id}/active`, session, { active: false })).statusCode,
        `POST active ${label}`,
      ).toBe(403);
    }

    // Nimic nu s-a schimbat.
    expect((await users.listUsers()).map((user) => user.username)).not.toContain("intrus");
    expect(await users.findActiveByUsername("doina")).toMatchObject({ active: true });
    const authenticator = makeAuthenticator();
    await expect(authenticator.authenticateOwner("doina", passwordOf("doina"))).resolves.toMatchObject({ ok: true });
  });

  test("fără sesiune: 401 pe rutele de administrare; fără token CSRF: 403", async () => {
    await insertFixtureAccounts();
    const app = startApp();
    const owner = await loginOk(app, ENV_OWNER.username, ENV_OWNER.password);
    const csrf = await app.inject({ method: "GET", url: "/auth/csrf" });
    const anonymous: Session = {
      cookie: String(csrf.headers["set-cookie"]).split(";", 1)[0]!,
      token: csrf.json<{ csrfToken: string }>().csrfToken,
    };
    const victim = (await users.listUsers())[0]!;

    expect((await get(app, "/crm/users")).statusCode).toBe(401);
    expect((await post(app, "/crm/users", anonymous, { username: "x1x" })).statusCode).toBe(401);
    expect((await post(app, `/crm/users/${victim.id}/password`, anonymous, { password: "parola-furata-12345" })).statusCode).toBe(401);
    expect((await post(app, `/crm/users/${victim.id}/active`, anonymous, { active: false })).statusCode).toBe(401);

    const noToken = await app.inject({
      method: "POST",
      url: "/crm/users",
      headers: { cookie: owner.cookie },
      payload: { username: "fara-token", displayName: "Fara token", role: "content", password: "parola-fara-token-1" },
    });
    expect(noToken.statusCode).toBe(403);
    expect((await users.listUsers()).map((user) => user.username)).not.toContain("fara-token");
  });

  test("ownerul creează un cont; parola nu se întoarce, contul intră, jurnalul are actorul", async () => {
    const app = startApp();
    const owner = await loginOk(app, ENV_OWNER.username, ENV_OWNER.password);
    const password = "parola-noua-Manager-1";

    const created = await post(app, "/crm/users", owner, {
      username: "  Manager ",
      displayName: " Manager Operator ",
      role: "operator",
      page: "Skin Look",
      password,
    });

    expect(created.statusCode).toBe(201);
    const body = created.json<{ user: Record<string, unknown> }>();
    expect(body.user).toMatchObject({
      username: "Manager",
      displayName: "Manager Operator",
      role: "operator",
      page: "Skin Look",
      active: true,
    });
    expect(created.body).not.toContain(password);
    expect(created.body).not.toMatch(/argon2|passwordHash|password_hash/i);

    const session = await loginOk(app, "Manager", password);
    expect((await get(app, "/crm/me", session)).json()).toMatchObject({ user: { role: "operator", page: "Skin Look" } });

    const audit = (await auditRows()).filter((row) => row.action === "crm_user_created");
    expect(audit).toEqual([
      expect.objectContaining({
        actor_type: "human",
        actor_id: ENV_OWNER.username,
        entity_id: (body.user as { id: string }).id,
      }),
    ]);
    await expectAuditWithoutSecrets([...allPasswords(), password]);
  });

  test("validarea la creare: nume, rol, pagină, parolă; duplicatul dă 409", async () => {
    const app = startApp();
    const owner = await loginOk(app, ENV_OWNER.username, ENV_OWNER.password);
    const valid = { username: "cont-nou", displayName: "Cont Nou", role: "caller", password: "parola-cont-nou-123" };
    const attempt = async (overrides: Record<string, unknown>) => {
      const response = await post(app, "/crm/users", owner, { ...valid, ...overrides });
      return { status: response.statusCode, body: response.json<{ status?: string; field?: string }>() };
    };

    expect(await attempt({ username: "ab" })).toEqual({ status: 400, body: { status: "invalid_request", field: "username" } });
    expect((await attempt({ username: "nume cu spatiu" })).status).toBe(400);
    expect((await attempt({ username: 5 })).status).toBe(400);
    expect(await attempt({ displayName: "   " })).toEqual({ status: 400, body: { status: "invalid_request", field: "displayName" } });
    expect((await attempt({ displayName: "x".repeat(101) })).body.field).toBe("displayName");
    expect(await attempt({ role: "admin" })).toEqual({ status: 400, body: { status: "invalid_request", field: "role" } });
    expect(await attempt({ role: "operator" })).toEqual({ status: 400, body: { status: "invalid_request", field: "page" } });
    expect((await attempt({ role: "operator", page: "Altceva" })).body.field).toBe("page");
    expect(await attempt({ role: "content", page: "Skin Look" })).toEqual({ status: 400, body: { status: "invalid_request", field: "page" } });
    expect(await attempt({ password: "scurta" })).toEqual({ status: 400, body: { status: "invalid_request", field: "password" } });
    expect((await attempt({ password: "a".repeat(11) })).status).toBe(400);
    expect((await attempt({ password: "a".repeat(201) })).status).toBe(400);
    expect((await attempt({ password: 123456789012 })).status).toBe(400);
    expect(await users.listUsers()).toEqual([]);

    expect((await attempt({ password: "a".repeat(12) })).status).toBe(201);
    expect((await attempt({ username: "operator-ok", role: "operator", page: "Online" })).status).toBe(201);
    expect(await attempt({ username: "OPERATOR-OK", role: "content" })).toEqual({
      status: 409,
      body: { status: "username_taken" },
    });
    expect(await users.listUsers()).toHaveLength(2);
  });

  test("ownerul schimbă parola unui cont: parola nouă min. 12 caractere, nu se întoarce, jurnal fără parolă", async () => {
    await insertFixtureAccounts();
    const app = startApp();
    const owner = await loginOk(app, ENV_OWNER.username, ENV_OWNER.password);
    const target = (await users.listUsers()).find((user) => user.username === "Operator")!;
    const newPassword = "parola-schimbata-Operator";

    const tooShort = await post(app, `/crm/users/${target.id}/password`, owner, { password: "scurta12345" });
    expect(tooShort.statusCode).toBe(400);
    const missing = await post(app, `/crm/users/${target.id}/password`, owner, {});
    expect(missing.statusCode).toBe(400);
    const unknown = await post(app, `/crm/users/${randomUUID()}/password`, owner, { password: newPassword });
    expect(unknown.statusCode).toBe(404);
    const notUuid = await post(app, "/crm/users/nu-e-uuid/password", owner, { password: newPassword });
    expect(notUuid.statusCode).toBe(404);

    const changed = await post(app, `/crm/users/${target.id}/password`, owner, { password: newPassword });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({ status: "password_changed" });
    expect(changed.body).not.toContain(newPassword);

    expect((await loginAs(startApp(), "Operator", passwordOf("Operator"))).status).toBe(401);
    expect((await loginAs(startApp(), "Operator", newPassword)).status).toBe(200);
    const audit = (await auditRows()).filter((row) => row.action === "crm_user_password_changed");
    expect(audit).toEqual([
      expect.objectContaining({ actor_type: "human", actor_id: ENV_OWNER.username, entity_id: target.id }),
    ]);
    await expectAuditWithoutSecrets([...allPasswords(), newPassword, "scurta12345"]);
  });

  test("ownerul dezactivează un cont: nu mai intră, iar sesiunea lui deja deschisă se închide", async () => {
    await insertFixtureAccounts();
    const app = startApp();
    const owner = await loginOk(app, ENV_OWNER.username, ENV_OWNER.password);
    const operator = await loginOk(app, "Manager", passwordOf("Manager"));
    const target = (await users.listUsers()).find((user) => user.username === "Manager")!;
    expect((await get(app, "/crm/me", operator)).statusCode).toBe(200);

    const invalid = await post(app, `/crm/users/${target.id}/active`, owner, { active: "nu" });
    expect(invalid.statusCode).toBe(400);
    const unknown = await post(app, `/crm/users/${randomUUID()}/active`, owner, { active: false });
    expect(unknown.statusCode).toBe(404);

    const deactivated = await post(app, `/crm/users/${target.id}/active`, owner, { active: false });
    expect(deactivated.statusCode).toBe(200);
    expect(deactivated.json()).toMatchObject({ status: "deactivated", user: { username: "Manager", active: false } });

    // Sesiunea deschisă înainte de dezactivare nu mai funcționează și cookie-ul se șterge.
    const stale = await get(app, "/crm/me", operator);
    expect(stale.statusCode).toBe(401);
    expect(String(stale.headers["set-cookie"])).toMatch(/Max-Age=0/i);
    expect((await loginAs(app, "Manager", passwordOf("Manager"))).status).toBe(401);

    const reactivated = await post(app, `/crm/users/${target.id}/active`, owner, { active: true });
    expect(reactivated.json()).toMatchObject({ status: "activated", user: { active: true } });
    expect((await loginAs(app, "Manager", passwordOf("Manager"))).status).toBe(200);
    expect((await auditRows()).map((row) => row.action).filter((action) => action.includes("activated")).sort()).toEqual([
      "crm_user_activated",
      "crm_user_deactivated",
    ]);
  });

  test("un cont schimbat în baza de date se vede la următoarea cerere, nu doar la următorul login", async () => {
    await insertFixtureAccounts();
    const app = startApp();
    const session = await loginOk(app, "victor", passwordOf("victor"));
    expect((await get(app, "/crm/me", session)).json()).toMatchObject({ user: { role: "logistics" } });

    // Rolul din cookie nu se mai crede: contul se citește din baza de date la fiecare cerere.
    await pool.query("UPDATE crm_users SET role = 'content' WHERE username = 'victor'");

    const me = await get(app, "/crm/me", session);
    expect(me.json()).toMatchObject({ user: { role: "content" }, actions: ["order.view"] });
    const forbidden = await get(app, "/crm/users", session);
    expect(forbidden.statusCode).toBe(403);
  });
});

describe("scriptul crm-user", () => {
  const password = "parola-din-stdin-12345";
  const run = (argv: string[], read: () => Promise<string> = async () => password) =>
    runCrmUserCommand(argv, { users, readPassword: read });

  test("create: normalizează numele, ia parola din stdin și jurnalizează cu actorul scriptului", async () => {
    const readPassword = vi.fn(async () => password);

    const result = await run(
      ["create", "--username", " Operator ", "--name", "Operator", "--role", "caller"],
      readPassword,
    );

    expect(result).toEqual({
      ok: true,
      action: "created",
      user: {
        id: expect.any(String),
        username: "Operator",
        displayName: "Operator",
        role: "caller",
        page: null,
        active: true,
      },
    });
    expect(readPassword).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(password);
    expect(JSON.stringify(result)).not.toMatch(/argon2/i);
    await expect(makeAuthenticator().authenticateOwner("Operator", password)).resolves.toMatchObject({ ok: true });
    const audit = await auditRows();
    expect(audit.find((row) => row.action === "crm_user_created")).toMatchObject({
      actor_type: "system",
      actor_id: "crm-user-cli",
    });
    await expectAuditWithoutSecrets([password]);
  });

  test("create operator cere pagina; celelalte roluri nu o primesc", async () => {
    await expect(
      run(["create", "--username", "Manager", "--name", "Manager", "--role", "operator"]),
    ).rejects.toBeInstanceOf(CrmUserCliError);
    await expect(
      run(["create", "--username", "doina", "--name", "Doina", "--role", "content", "--page", "Skin Look"]),
    ).rejects.toBeInstanceOf(CrmUserCliError);
    const ok = await run(["create", "--username", "Manager", "--name", "Manager", "--role", "operator", "--page", "Skin Look"]);
    expect(ok).toMatchObject({ user: { role: "operator", page: "Skin Look" } });
  });

  test("create respinge date greșite fără să citească parola și fără să scrie nimic", async () => {
    const readPassword = vi.fn(async () => password);
    const bad: string[][] = [
      ["create", "--name", "Fără nume de cont", "--role", "caller"],
      ["create", "--username", "ab", "--name", "Prea scurt", "--role", "caller"],
      ["create", "--username", "Operator", "--role", "caller"],
      ["create", "--username", "Operator", "--name", "Operator"],
      ["create", "--username", "Operator", "--name", "Operator", "--role", "admin"],
      ["create", "--username", "Operator", "--name", "Operator", "--role", "caller", "--parola", "x"],
      ["create", "extra", "--username", "Operator", "--name", "Operator", "--role", "caller"],
      ["sterge", "--username", "Operator"],
      [],
    ];
    for (const argv of bad) {
      await expect(run(argv, readPassword), argv.join(" ")).rejects.toBeInstanceOf(CrmUserCliError);
    }
    expect(readPassword).not.toHaveBeenCalled();
    await expect(users.listUsers()).resolves.toEqual([]);
  });

  test("create cu parolă invalidă sau cont existent nu schimbă nimic", async () => {
    await expect(
      run(["create", "--username", "Operator", "--name", "Operator", "--role", "caller"], async () => "scurta"),
    ).rejects.toBeInstanceOf(CrmUserCliError);
    await expect(users.listUsers()).resolves.toEqual([]);

    await run(["create", "--username", "Operator", "--name", "Operator", "--role", "caller"]);
    await expect(
      run(["create", "--username", "Operator", "--name", "Alta", "--role", "content"]),
    ).rejects.toThrow(/există deja/);
    await expect(users.listUsers()).resolves.toHaveLength(1);
  });

  test("set-password, deactivate și activate lucrează după nume, și pe conturi inactive", async () => {
    await run(["create", "--username", "Operator", "--name", "Operator", "--role", "caller"]);
    const newPassword = "alta-parola-din-stdin-1";

    const changed = await run(["set-password", "--username", "Operator"], async () => newPassword);
    expect(changed).toMatchObject({ ok: true, action: "password_changed", user: { username: "Operator" } });
    expect(JSON.stringify(changed)).not.toContain(newPassword);
    const authenticator = makeAuthenticator();
    await expect(authenticator.authenticateOwner("Operator", password)).resolves.toEqual({ ok: false });
    await expect(authenticator.authenticateOwner("Operator", newPassword)).resolves.toMatchObject({ ok: true });

    const readPassword = vi.fn(async () => password);
    const off = await run(["deactivate", "--username", "Operator"], readPassword);
    expect(off).toMatchObject({ action: "deactivated", user: { active: false } });
    await expect(authenticator.authenticateOwner("Operator", newPassword)).resolves.toEqual({ ok: false });

    const on = await run(["activate", "--username", "Operator"], readPassword);
    expect(on).toMatchObject({ action: "activated", user: { active: true } });
    await expect(authenticator.authenticateOwner("Operator", newPassword)).resolves.toMatchObject({ ok: true });
    expect(readPassword).not.toHaveBeenCalled();

    await expect(run(["deactivate", "--username", "nimeni"])).rejects.toThrow(/nu există/);
    await expect(
      run(["set-password", "--username", "Operator"], async () => "scurta"),
    ).rejects.toBeInstanceOf(CrmUserCliError);
    await expectAuditWithoutSecrets([password, newPassword]);
  });
});
