import { randomUUID } from "node:crypto";

import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { createCrmOrderApi } from "../../src/crm/crmOrderApi.js";
import { createCrmSheetWriter, type CrmSheetWriter } from "../../src/crm/crmSheetWriter.js";
import { STATUS_ACTIONS, STATUS_ACTION_DEFINITIONS, type StatusAction } from "../../src/crm/orderStatusActions.js";
import { createUserAuthenticator } from "../../src/dashboard/auth.js";
import { createCrmUserRepository } from "../../src/db/crmUserRepository.js";
import { buildApp } from "../../src/http/app.js";
import { ONLINE_HEADERS_READY, SKIN_HEADERS, createFakeSheets } from "../helpers/fakeCrmSheets.js";
import {
  ENV_OWNER,
  TEST_ACCOUNTS,
  createTestDatabase,
  hashEnvOwnerPassword,
  insertAccounts,
  type TestDatabase,
} from "../helpers/crmTestDb.js";
import { STATUS_TEST_PERSONAL, httpHelpers, seedStatusOrder } from "../helpers/crmStatusFixtures.js";

const SKIN_ID = "skin-sheet";
const ONLINE_ID = "online-sheet";

let database: TestDatabase;
let pool: Pool;
let app: FastifyInstance;
let fake: ReturnType<typeof createFakeSheets>;
let realWriter: CrmSheetWriter;
let http: ReturnType<typeof httpHelpers>;
const unconfigured = new Set<string>();

const writer: CrmSheetWriter = {
  isConfigured: (page) => !unconfigured.has(page) && realWriter.isConfigured(page),
  hasSheetId: (page) => !unconfigured.has(page) && realWriter.hasSheetId(page),
  findByExternalKey: (page, key) => realWriter.findByExternalKey(page, key),
  appendOrder: (page, order) => realWriter.appendOrder(page, order),
};

const ALL_ROLES_ACCOUNTS = [...TEST_ACCOUNTS.map((account) => account.username), ENV_OWNER.username];

beforeAll(async () => {
  database = await createTestDatabase("status_routes");
  pool = database.pool;
  await insertAccounts(pool);
  fake = createFakeSheets([
    { spreadsheetId: SKIN_ID, headers: SKIN_HEADERS, rows: [] },
    { spreadsheetId: ONLINE_ID, headers: ONLINE_HEADERS_READY, rows: [] },
  ]);
  realWriter = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api });
  const users = createCrmUserRepository(pool);
  app = buildApp({
    readiness: async () => true,
    dashboard: {
      auth: createUserAuthenticator({
        owner: { username: ENV_OWNER.username, passwordHash: await hashEnvOwnerPassword() },
        users,
        maxFailures: 1000,
        maxFailuresPerIp: 1000,
        maxGlobalAttempts: 10_000,
      }),
      sessionSecret: "0123456789abcdef0123456789abcdef0123456789abcdef",
      sessionSalt: "skin-look-test!!",
      production: false,
      views: { buildSystemStatus: vi.fn(async () => ({})) },
      switches: { getSwitch: vi.fn(), setSwitch: vi.fn() },
      conversations: { takeover: vi.fn(), resume: vi.fn(), approveReply: vi.fn() },
      orderApprovals: { approveOrder: vi.fn() },
      crmUsers: users,
      crmOrders: createCrmOrderApi({ pool, writer }),
    } as never,
  });
  await app.ready();
  http = httpHelpers(app);
}, 60_000);

afterAll(async () => {
  await app.close();
  await database.drop();
}, 60_000);

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE orders, contacts, audit_log, exceptions CASCADE");
  await pool.query("UPDATE crm_users SET active = true");
  fake.calls.length = 0;
  fake.writes.length = 0;
  unconfigured.clear();
});

const statusUrl = (orderId: string): string => `/crm/api/comenzi/${orderId}/status`;
const body = (action: string, overrides: Record<string, unknown> = {}) => ({ action, idempotencyKey: randomUUID(), ...overrides });

async function counts() {
  const result = await pool.query(
    `SELECT (SELECT count(*)::int FROM crm_status_sheet_writes) AS queue,
            (SELECT count(*)::int FROM audit_log WHERE action = 'crm_order_status_changed') AS audit,
            (SELECT count(*)::int FROM order_status_events) AS events`,
  );
  return result.rows[0] as { queue: number; audit: number; events: number };
}

/** Starea de pornire din care acțiunea e permisă de tabelul de tranziții. */
function startingState(action: StatusAction): { status: string; legacyStatus: string } {
  if (action === "returned_physically" || action === "exchange_returned") return { status: "handed_to_courier_legacy", legacyStatus: "3. Livrat" };
  if (action === "call_again") return { status: "on_hold", legacyStatus: "16. In asteptare" };
  return { status: "pre_order", legacyStatus: "1. Precomanda" };
}

describe("POST /crm/api/comenzi/:id/status", () => {
  test("fără token CSRF: 403; fără sesiune: 401; nimic nu se schimbă și nicio foaie nu e atinsă", async () => {
    const { id } = await seedStatusOrder(pool);
    const session = await http.sessionOf("Manager");
    const noToken = await app.inject({ method: "POST", url: statusUrl(id), headers: { cookie: session.cookie }, payload: body("on_hold") });
    expect(noToken.statusCode).toBe(403);
    const wrongToken = await app.inject({
      method: "POST",
      url: statusUrl(id),
      headers: { cookie: session.cookie, "x-csrf-token": "token-gresit" },
      payload: body("on_hold"),
    });
    expect(wrongToken.statusCode).toBe(403);

    const csrf = await app.inject({ method: "GET", url: "/auth/csrf" });
    const anonymous = await http.post(
      statusUrl(id),
      { cookie: String(csrf.headers["set-cookie"]).split(";", 1)[0]!, token: csrf.json<{ csrfToken: string }>().csrfToken },
      body("on_hold"),
    );
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toEqual({ status: "unauthorized" });

    expect(await counts()).toEqual({ queue: 0, audit: 0, events: 1 });
    expect((await pool.query(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0]).toEqual({ status: "pre_order" });
    expect(fake.calls).toEqual([]);
  });

  test("operatorul pune comanda în așteptare: 200, răspuns fără date personale, `no-store`, schimbarea în coadă", async () => {
    const { id } = await seedStatusOrder(pool);

    const response = await http.post(statusUrl(id), await http.sessionOf("Manager"), body("on_hold"));

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({
      status: "changed",
      orderId: id,
      action: "on_hold",
      orderStatus: "on_hold",
      legacyStatus: "16. In asteptare",
      statusLabel: "În așteptare",
      sync: { state: "pending" },
      message: "Statusul a fost schimbat în „În așteptare”. Se scrie în foaia CRM Skin Look în ~1 minut.",
    });
    expect(response.body).not.toContain(STATUS_TEST_PERSONAL.name);
    expect(response.body).not.toContain("69777888");
    expect(await counts()).toEqual({ queue: 1, audit: 1, events: 2 });
    // API-ul nu are acces la foaie: nu citește și nu scrie nimic în ea.
    expect(fake.calls).toEqual([]);
  });

  test("fiecare cont × fiecare acțiune: 200 numai unde matricea CRM dă dreptul pe pagina comenzii, altfel 403 fără nicio schimbare", async () => {
    const ALL = [...STATUS_ACTIONS];
    const BY_CALL_RESULT_AND_CANCEL: StatusAction[] = ["on_hold", "call_again", "no_answer", "cancel"];
    const DELIVERY: StatusAction[] = ["handover", "returned_physically", "exchange_returned"];
    const expectedOnSkinOrder: Record<string, StatusAction[]> = {
      "owner-db": ALL,
      [ENV_OWNER.username]: ALL,
      Manager: BY_CALL_RESULT_AND_CANCEL,
      diana: [],
      Operator: BY_CALL_RESULT_AND_CANCEL,
      victor: DELIVERY,
      doina: [],
      contabil: [],
    };
    expect(Object.keys(expectedOnSkinOrder).sort()).toEqual([...ALL_ROLES_ACCOUNTS].sort());

    for (const [username, allowed] of Object.entries(expectedOnSkinOrder)) {
      const session = await http.sessionOf(username);
      for (const action of STATUS_ACTIONS) {
        const { status, legacyStatus } = startingState(action);
        const { id } = await seedStatusOrder(pool, { status, legacyStatus });
        const before = await counts();

        const response = await http.post(statusUrl(id), session, body(action));

        const label = `${username} × ${action}`;
        if (allowed.includes(action)) {
          expect(response.statusCode, label).toBe(200);
          expect(response.json<{ orderStatus: string }>().orderStatus, label).toBe(STATUS_ACTION_DEFINITIONS[action].orderStatus);
        } else {
          expect(response.statusCode, label).toBe(403);
          expect(response.json(), label).toEqual({ status: "forbidden" });
          expect(await counts(), label).toEqual(before);
          expect((await pool.query(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0], label).toEqual({ status });
        }
      }
    }
  });

  test("operatorul pe pagina celuilalt: 403, în ambele sensuri; pe a lui: 200", async () => {
    const skin = await seedStatusOrder(pool);
    const online = await seedStatusOrder(pool, { page: "Online" });
    expect((await http.post(statusUrl(online.id), await http.sessionOf("Manager"), body("cancel"))).statusCode).toBe(403);
    expect((await http.post(statusUrl(skin.id), await http.sessionOf("diana"), body("cancel"))).statusCode).toBe(403);
    expect((await http.post(statusUrl(online.id), await http.sessionOf("diana"), body("no_answer"))).statusCode).toBe(200);
    expect((await http.post(statusUrl(skin.id), await http.sessionOf("Manager"), body("no_answer"))).statusCode).toBe(200);
  });

  test("comanda fără pagină: numai ownerul poate; ceilalți 403", async () => {
    const { id } = await seedStatusOrder(pool, { page: null, crmId: null, source: "F", sourceOrderId: "meta:fara-pagina", legacyStatus: null });
    for (const username of ["Manager", "diana", "Operator", "victor", "doina", "contabil"]) {
      expect((await http.post(statusUrl(id), await http.sessionOf(username), body("cancel"))).statusCode, username).toBe(403);
    }
    const response = await http.post(statusUrl(id), await http.sessionOf("owner-db"), body("cancel"));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "changed", sync: null });
  });

  test("retrimiterea aceleiași chei: 200 `already_changed`, aceeași comandă, o singură schimbare", async () => {
    const { id } = await seedStatusOrder(pool);
    const session = await http.sessionOf("Manager");
    const payload = body("no_answer");

    const first = await http.post(statusUrl(id), session, payload);
    const second = await http.post(statusUrl(id), session, payload);

    expect(first.json()).toMatchObject({ status: "changed" });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ status: "already_changed", orderId: id, action: "no_answer", orderStatus: "no_answer" });
    expect(second.json<{ message: string }>().message).toContain("deja salvată");
    expect(await counts()).toEqual({ queue: 1, audit: 1, events: 2 });
  });

  test("tranziție nepermisă, „deja în acest status”, scriere în curs sau conflict: 409 cu motivul, fără schimbare", async () => {
    const session = await http.sessionOf("owner-db");
    const done = await seedStatusOrder(pool, { status: "cancelled", legacyStatus: "4. Anulat" });

    const notAllowed = await http.post(statusUrl(done.id), session, body("on_hold"));
    expect(notAllowed.statusCode).toBe(409);
    expect(notAllowed.json()).toMatchObject({ status: "refused", reason: "not_allowed" });
    const same = await http.post(statusUrl(done.id), session, body("cancel"));
    expect(same.statusCode).toBe(409);
    expect(same.json()).toMatchObject({ status: "refused", reason: "same_status" });
    expect(same.json<{ message: string }>().message).toContain("deja");

    const busy = await seedStatusOrder(pool);
    await http.post(statusUrl(busy.id), session, body("on_hold"));
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'writing' WHERE order_id = $1`, [busy.id]);
    const pending = await http.post(statusUrl(busy.id), session, body("cancel"));
    expect(pending.statusCode).toBe(409);
    expect(pending.json()).toMatchObject({ status: "refused", reason: "sync_pending" });

    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'conflict' WHERE order_id = $1`, [busy.id]);
    const conflict = await http.post(statusUrl(busy.id), session, body("cancel"));
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ status: "refused", reason: "sync_conflict" });

    // Două comenzi (câte un eveniment la creare) și o singură schimbare acceptată (`pre_order` → `on_hold`).
    expect(await counts()).toEqual({ queue: 1, audit: 1, events: 3 });
  });

  test("cerere invalidă: 400 cu câmpul; comandă inexistentă sau ID greșit: 404", async () => {
    const { id } = await seedStatusOrder(pool);
    const session = await http.sessionOf("owner-db");

    const unknownAction = await http.post(statusUrl(id), session, body("stergere"));
    expect(unknownAction.statusCode).toBe(400);
    expect(unknownAction.json()).toMatchObject({ status: "invalid_request", field: "action" });
    const noKey = await http.post(statusUrl(id), session, { action: "on_hold" });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json()).toMatchObject({ status: "invalid_request", field: "idempotencyKey" });
    const noBody = await http.post(statusUrl(id), session, undefined);
    expect(noBody.statusCode).toBe(400);

    const missing = await http.post(statusUrl("99999999-9999-4999-8999-999999999999"), session, body("on_hold"));
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ status: "not_found" });
    expect((await http.post(statusUrl("nu-e-uuid"), session, body("on_hold"))).statusCode).toBe(404);
    expect(await counts()).toEqual({ queue: 0, audit: 0, events: 1 });
  });

  test("pagina fără foaie configurată: 503 cu mesaj clar; cealaltă pagină merge", async () => {
    const online = await seedStatusOrder(pool, { page: "Online" });
    const skin = await seedStatusOrder(pool);
    unconfigured.add("Online");
    const session = await http.sessionOf("owner-db");

    const refused = await http.post(statusUrl(online.id), session, body("on_hold"));
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ status: "sheet_not_configured" });
    expect(refused.json<{ message: string }>().message).toContain("CRM_ONLINE_SHEET_ID");
    expect((await http.post(statusUrl(skin.id), session, body("on_hold"))).statusCode).toBe(200);
  });

  test("un cont dezactivat pierde accesul imediat: 401", async () => {
    const { id } = await seedStatusOrder(pool);
    const session = await http.sessionOf("Operator");
    await pool.query("UPDATE crm_users SET active = false WHERE username = 'Operator'");
    expect((await http.post(statusUrl(id), session, body("on_hold"))).statusCode).toBe(401);
    http.forget("Operator");
    expect(await counts()).toEqual({ queue: 0, audit: 0, events: 1 });
  });

  test("fără `crmOrders` ruta nu se înregistrează", async () => {
    const users = createCrmUserRepository(pool);
    const bare = buildApp({
      readiness: async () => true,
      dashboard: {
        auth: createUserAuthenticator({ owner: { username: ENV_OWNER.username, passwordHash: await hashEnvOwnerPassword() }, users }),
        sessionSecret: "0123456789abcdef0123456789abcdef0123456789abcdef",
        sessionSalt: "skin-look-test!!",
        production: false,
        views: {},
        switches: {},
        conversations: {},
        orderApprovals: {},
        crmUsers: users,
      } as never,
    });
    const response = await bare.inject({ method: "POST", url: statusUrl("99999999-9999-4999-8999-999999999999"), payload: body("on_hold") });
    expect([403, 404]).toContain(response.statusCode);
    await bare.close();
  });
});
