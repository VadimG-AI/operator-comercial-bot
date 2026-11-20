import { randomUUID } from "node:crypto";

import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { runCrmImport } from "../../scripts/crm-import.js";
import { createCrmOrderApi } from "../../src/crm/crmOrderApi.js";
import { searchCustomerByPhone, searchCatalogProducts, CrmSearchError } from "../../src/crm/crmSearch.js";
import { createCrmSheetWriter, type CrmSheetWriter } from "../../src/crm/crmSheetWriter.js";
import { createCrmOrder, type CrmOrderUser } from "../../src/crm/orderCreation.js";
import { ENV_OWNER_ID } from "../../src/crm/permissions.js";
import { createUserAuthenticator } from "../../src/dashboard/auth.js";
import { createCrmUserRepository } from "../../src/db/crmUserRepository.js";
import { buildApp } from "../../src/http/app.js";
import {
  ONLINE_HEADERS_READY,
  SKIN_HEADERS,
  createFakeSheets,
} from "../helpers/fakeCrmSheets.js";
import {
  ENV_OWNER,
  TEST_ACCOUNTS,
  TEST_CATALOG,
  createTestDatabase,
  hashEnvOwnerPassword,
  insertAccounts,
  passwordOf,
  seedCatalog,
  type TestDatabase,
} from "../helpers/crmTestDb.js";

const SKIN_ID = "skin-sheet";
const ONLINE_ID = "online-sheet";
const NOW = new Date("2026-11-16T10:00:00.000Z");

let database: TestDatabase;
let pool: Pool;
let app: FastifyInstance;
let fake: ReturnType<typeof createFakeSheets>;
let realWriter: CrmSheetWriter;
let clock = NOW;
/** Paginile pe care writerul „nu are foaie” în testul curent. */
const unconfigured = new Set<string>();

const writer: CrmSheetWriter = {
  isConfigured: (page) => !unconfigured.has(page) && realWriter.isConfigured(page),
  hasSheetId: (page) => !unconfigured.has(page) && realWriter.hasSheetId(page),
  findByExternalKey: (page, key) => realWriter.findByExternalKey(page, key),
  appendOrder: (page, order) => realWriter.appendOrder(page, order),
};

type Session = { cookie: string; token: string };

async function login(username: string, password: string): Promise<{ status: number; body: unknown; session: Session }> {
  const csrf = await app.inject({ method: "GET", url: "/auth/csrf" });
  const cookie = String(csrf.headers["set-cookie"]).split(";", 1)[0]!;
  const token = csrf.json<{ csrfToken: string }>().csrfToken;
  const response = await app.inject({
    method: "POST",
    url: "/auth/login",
    headers: { cookie, "x-csrf-token": token },
    payload: { username, password },
  });
  if (response.statusCode !== 200) return { status: response.statusCode, body: response.json(), session: { cookie, token } };
  const sessionCookie = String(response.headers["set-cookie"]).split(";", 1)[0]!;
  const fresh = await app.inject({ method: "GET", url: "/auth/csrf", headers: { cookie: sessionCookie } });
  return {
    status: 200,
    body: response.json(),
    session: {
      cookie: fresh.headers["set-cookie"] === undefined ? sessionCookie : String(fresh.headers["set-cookie"]).split(";", 1)[0]!,
      token: fresh.json<{ csrfToken: string }>().csrfToken,
    },
  };
}

const sessions = new Map<string, Session>();

async function sessionOf(username: string): Promise<Session> {
  const cached = sessions.get(username);
  if (cached !== undefined) return cached;
  const result = await login(username, username === ENV_OWNER.username ? ENV_OWNER.password : passwordOf(username));
  expect(result.status).toBe(200);
  sessions.set(username, result.session);
  return result.session;
}

const get = (url: string, session?: Session) =>
  app.inject({ method: "GET", url, ...(session === undefined ? {} : { headers: { cookie: session.cookie } }) });
const post = (url: string, session: Session | undefined, payload: unknown) =>
  app.inject({
    method: "POST",
    url,
    headers: session === undefined ? {} : { cookie: session.cookie, "x-csrf-token": session.token },
    payload: payload as object,
  });

const body = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: randomUUID(),
  phone: "069123456",
  name: "Client Test",
  address: "Str. Test 1, Chișinău",
  courier: "NP adresa",
  source: "F",
  comment: "",
  lines: [{ sku: TEST_CATALOG.avocado.sku, quantity: 2 }],
  ...overrides,
});

async function counts() {
  const result = await pool.query(
    `SELECT (SELECT count(*)::int FROM orders) AS orders, (SELECT count(*)::int FROM audit_log WHERE entity_type = 'order') AS audit`,
  );
  return result.rows[0] as { orders: number; audit: number };
}

const ROLE_OF = new Map(TEST_ACCOUNTS.map((account) => [account.username, account]));
const CAN_CREATE = ["Manager", "diana", "Operator", "owner-db", ENV_OWNER.username];
const CANNOT_CREATE = ["victor", "doina", "contabil"];

const operatorUser = (username: string): CrmOrderUser => {
  const account = ROLE_OF.get(username)!;
  return { id: randomUUID(), username, role: account.role, page: account.page, active: true };
};

beforeAll(async () => {
  database = await createTestDatabase("routes");
  pool = database.pool;
  await seedCatalog(pool);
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
      crmOrders: createCrmOrderApi({ pool, writer, now: () => clock }),
    } as never,
  });
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app.close();
  await database.drop();
}, 60_000);

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE orders, contacts, audit_log, exceptions CASCADE");
  await pool.query("UPDATE crm_users SET active = true");
  fake.sheet(SKIN_ID).rows.length = 0;
  fake.sheet(ONLINE_ID).rows.length = 0;
  fake.calls.length = 0;
  fake.writes.length = 0;
  fake.failures.get = 0;
  fake.failures.write = 0;
  unconfigured.clear();
  clock = NOW;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("autentificarea și pagina de start", () => {
  test("după login, ownerul din env merge la `/`, toate celelalte conturi la `/crm`", async () => {
    for (const account of TEST_ACCOUNTS) {
      const result = await login(account.username, passwordOf(account.username));
      expect(result.status, account.username).toBe(200);
      expect(result.body, account.username).toEqual({ status: "authenticated", redirect: "/crm" });
    }
    const envOwner = await login(ENV_OWNER.username, ENV_OWNER.password);
    expect(envOwner.body).toEqual({ status: "authenticated", redirect: "/" });
    const wrong = await login("Manager", "parola-gresita-1234");
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ status: "invalid" });
  });

  test("pagina de login urmează `redirect`-ul primit de la server", async () => {
    const page = await get("/auth/login");
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("d.redirect||'/'");
  });

  test("`/crm` fără sesiune trimite la login; cu sesiune arată numele, rolul și, dacă are dreptul, link-ul „Comandă nouă”", async () => {
    const anonymous = await get("/crm");
    expect(anonymous.statusCode).toBe(302);
    expect(anonymous.headers.location).toBe("/auth/login");

    const expected: Record<string, [string, boolean]> = {
      Manager: ["Manager · Operator · pagina Skin Look", true],
      diana: ["Diana · Operator · pagina Online", true],
      Operator: ["Operator · Apeluri", true],
      "owner-db": ["Owner din baza de date · Proprietar", true],
      [ENV_OWNER.username]: [`${ENV_OWNER.username} · Proprietar`, true],
      victor: ["Victor · Logistică", false],
      doina: ["Doina · Conținut", false],
      contabil: ["Contabilitate · Contabilitate", false],
    };
    for (const [username, [who, hasLink]] of Object.entries(expected)) {
      const response = await get("/crm", await sessionOf(username));
      expect(response.statusCode, username).toBe(200);
      expect(response.headers["content-type"], username).toContain("text/html");
      expect(response.headers["cache-control"], username).toBe("no-store");
      expect(response.body, username).toContain(who);
      expect(response.body.includes('href="/crm/comanda-noua"'), username).toBe(hasLink);
    }
  });

  test("un cont dezactivat pierde accesul imediat, nu la expirarea cookie-ului", async () => {
    const session = await sessionOf("Manager");
    expect((await get("/crm", session)).statusCode).toBe(200);
    await pool.query("UPDATE crm_users SET active = false WHERE username = 'Manager'");
    const redirected = await get("/crm", session);
    expect(redirected.statusCode).toBe(302);
    expect((await post("/crm/api/comenzi", session, body())).statusCode).toBe(401);
    sessions.delete("Manager");
  });
});

describe("formularul HTML", () => {
  test("operatorul vede pagina lui fără selector; apelurile și ownerul au selectorul cu ambele pagini", async () => {
    const skin = await get("/crm/comanda-noua", await sessionOf("Manager"));
    expect(skin.statusCode).toBe(200);
    expect(skin.body).toContain("Comandă nouă");
    expect(skin.body).toContain("Pagina CRM: <strong>Skin Look</strong>");
    expect(skin.body).not.toContain('id="page"');
    const online = await get("/crm/comanda-noua", await sessionOf("diana"));
    expect(online.body).toContain("Pagina CRM: <strong>Online</strong>");
    expect(online.body).not.toContain('id="page"');
    for (const username of ["Operator", "owner-db", ENV_OWNER.username]) {
      const html = (await get("/crm/comanda-noua", await sessionOf(username))).body;
      expect(html, username).toContain('<select id="page" name="page">');
      expect(html, username).toContain('<option value="Skin Look">');
      expect(html, username).toContain('<option value="Online">');
    }
    for (const username of ["Manager", "Operator"]) {
      const html = (await get("/crm/comanda-noua", await sessionOf(username))).body;
      for (const marker of ['id="phone"', 'id="name"', 'id="address"', 'id="courier"', 'id="source"', 'id="product-search"', 'id="total"', "Salvează"]) {
        expect(html, `${username} ${marker}`).toContain(marker);
      }
    }
  });

  test("fără sesiune: redirect la login; fără dreptul de a crea comenzi: 403 cu pagină de refuz", async () => {
    const anonymous = await get("/crm/comanda-noua");
    expect(anonymous.statusCode).toBe(302);
    expect(anonymous.headers.location).toBe("/auth/login");
    for (const username of CANNOT_CREATE) {
      const response = await get("/crm/comanda-noua", await sessionOf(username));
      expect(response.statusCode, username).toBe(403);
      expect(response.body, username).toContain("Acces refuzat");
      expect(response.body, username).not.toContain('id="phone"');
    }
  });

  test("fără `crmOrders` rutele formularului nu se înregistrează", async () => {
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
    expect((await bare.inject({ method: "GET", url: "/crm" })).statusCode).toBe(404);
    expect((await bare.inject({ method: "GET", url: "/crm/me" })).statusCode).toBe(401);
    await bare.close();
  });
});

describe("POST /crm/api/comenzi", () => {
  test("fără token CSRF: 403, fără sesiune: 401; nimic nu se salvează", async () => {
    const session = await sessionOf("Manager");
    const noToken = await app.inject({
      method: "POST",
      url: "/crm/api/comenzi",
      headers: { cookie: session.cookie },
      payload: body(),
    });
    expect(noToken.statusCode).toBe(403);
    const wrongToken = await app.inject({
      method: "POST",
      url: "/crm/api/comenzi",
      headers: { cookie: session.cookie, "x-csrf-token": "token-gresit" },
      payload: body(),
    });
    expect(wrongToken.statusCode).toBe(403);

    const csrf = await app.inject({ method: "GET", url: "/auth/csrf" });
    const anonymous = await post("/crm/api/comenzi", {
      cookie: String(csrf.headers["set-cookie"]).split(";", 1)[0]!,
      token: csrf.json<{ csrfToken: string }>().csrfToken,
    }, body());
    expect(anonymous.statusCode).toBe(401);
    expect(await counts()).toEqual({ orders: 0, audit: 0 });
    expect(fake.calls).toEqual([]);
  });

  test("operatorul Skin: 201, comanda în baza de date, rândul în foaia Skin, răspuns cu ID, starea foii și mesaj", async () => {
    const response = await post("/crm/api/comenzi", await sessionOf("Manager"), body());

    expect(response.statusCode).toBe(201);
    expect(response.headers["cache-control"]).toBe("no-store");
    const json = response.json<Record<string, unknown>>();
    expect(json).toMatchObject({
      status: "created",
      page: "Skin Look",
      totalAmount: "470.00",
      sheet: { status: "written", rowNumbers: [2], errorCode: null },
    });
    expect(json.orderId).toMatch(/^[0-9a-f-]{36}$/);
    expect(json.externalKey).toBe(`crm_form:${String(json.orderId)}`);
    expect(String(json.message)).toContain("salvată și scrisă în foaia CRM Skin Look (rândul 2)");

    const order = (await pool.query(`SELECT source, created_by_type, page, total_amount::text AS total, sheet_status FROM orders WHERE id = $1`, [json.orderId])).rows[0];
    expect(order).toEqual({ source: "crm_form", created_by_type: "operator", page: "Skin Look", total: "470.00", sheet_status: "written" });
    expect(fake.rowsWithKey(SKIN_ID, String(json.externalKey))).toEqual([2]);
    expect(fake.sheet(ONLINE_ID).rows).toEqual([]);
  });

  test("fiecare rol: operatorul numai pe pagina lui, apelurile și ownerul pe ambele, restul 403", async () => {
    const attempt = async (username: string, page?: string) =>
      (await post("/crm/api/comenzi", await sessionOf(username), body(page === undefined ? {} : { page }))).statusCode;

    expect(await attempt("Manager")).toBe(201);
    expect(await attempt("Manager", "Skin Look")).toBe(201);
    expect(await attempt("Manager", "Online")).toBe(403);
    expect(await attempt("diana")).toBe(201);
    expect(await attempt("diana", "Online")).toBe(201);
    expect(await attempt("diana", "Skin Look")).toBe(403);
    for (const username of ["Operator", "owner-db", ENV_OWNER.username]) {
      expect(await attempt(username, "Skin Look"), `${username} Skin`).toBe(201);
      expect(await attempt(username, "Online"), `${username} Online`).toBe(201);
      expect(await attempt(username), `${username} fără pagină`).toBe(400);
    }
    for (const username of CANNOT_CREATE) {
      expect(await attempt(username, "Skin Look"), `${username} Skin`).toBe(403);
      expect(await attempt(username, "Online"), `${username} Online`).toBe(403);
      expect(await attempt(username), `${username} fără pagină`).toBe(403);
    }
    const created = (await pool.query(`SELECT created_by_id, page FROM orders ORDER BY created_at`)).rows;
    expect(created).toHaveLength(2 + 1 + 1 + 3 * 2);
    expect(created.filter((row) => row.created_by_id === ENV_OWNER_ID)).toHaveLength(2);
    expect(created.filter((row) => row.page === "Online")).toHaveLength(2 + 3);
  });

  test("403 pentru rolurile fără drept: nimic salvat, nimic scris în foaie", async () => {
    for (const username of CANNOT_CREATE) {
      const response = await post("/crm/api/comenzi", await sessionOf(username), body({ page: "Skin Look" }));
      expect(response.statusCode, username).toBe(403);
      expect(response.json(), username).toEqual({ status: "forbidden" });
    }
    expect(await counts()).toEqual({ orders: 0, audit: 0 });
    expect(fake.calls).toEqual([]);
  });

  test("cerere invalidă: 400 cu câmpul și lista greșelilor; fără motiv la preț schimbat: 400", async () => {
    const session = await sessionOf("Manager");
    const invalid = await post("/crm/api/comenzi", session, body({ phone: "12", name: "", lines: [] }));
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({
      status: "invalid_request",
      field: "phone",
      errors: [{ field: "phone" }, { field: "name" }, { field: "lines" }],
    });
    const price = await post("/crm/api/comenzi", session, body({ lines: [{ sku: "SD40985", quantity: 1, price: "100" }] }));
    expect(price.statusCode).toBe(400);
    expect(price.json()).toMatchObject({ field: "lines[0].priceReason" });
    const unknown = await post("/crm/api/comenzi", session, body({ lines: [{ sku: "NU-EXISTA", quantity: 1 }] }));
    expect(unknown.json()).toMatchObject({ field: "lines[0].sku" });
    expect(await counts()).toEqual({ orders: 0, audit: 0 });
  });

  test("retrimiterea aceleiași chei: 200 `already_created`, aceeași comandă, un singur rând în foaie", async () => {
    const session = await sessionOf("Manager");
    const payload = body();
    const first = await post("/crm/api/comenzi", session, payload);
    const second = await post("/crm/api/comenzi", session, payload);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ status: "already_created", orderId: first.json<{ orderId: string }>().orderId });
    expect(await counts()).toMatchObject({ orders: 1 });
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(1);
  });

  test("foaia nu răspunde: 201 cu `retry` și mesajul de a nu introduce comanda a doua oară", async () => {
    fake.failures.write = 1;
    const response = await post("/crm/api/comenzi", await sessionOf("Operator"), body({ page: "Online" }));
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      status: "created",
      sheet: { status: "retry", rowNumbers: null, errorCode: "sheet_write_failed:503" },
    });
    expect(response.json<{ message: string }>().message).toContain("nu o introduce a doua oară");
    expect(await counts()).toMatchObject({ orders: 1 });
    expect(fake.sheet(ONLINE_ID).rows).toEqual([]);
  });

  test("pagina fără foaie configurată: 503 cu mesaj clar și nimic salvat", async () => {
    unconfigured.add("Online");
    const online = await post("/crm/api/comenzi", await sessionOf("diana"), body());
    expect(online.statusCode).toBe(503);
    expect(online.json()).toMatchObject({ status: "sheet_not_configured" });
    expect(online.json<{ message: string }>().message).toContain("CRM_ONLINE_SHEET_ID");
    expect(await counts()).toEqual({ orders: 0, audit: 0 });
    // Pagina cealaltă merge.
    expect((await post("/crm/api/comenzi", await sessionOf("Manager"), body())).statusCode).toBe(201);
  });
});

describe("GET /crm/api/clienti", () => {
  async function seedHistory() {
    const skin = operatorUser("Manager");
    const online = operatorUser("diana");
    const make = (who: CrmOrderUser, at: string, payload: Record<string, unknown>) =>
      createCrmOrder({ pool, writer: realWriter, now: () => new Date(at) }, who, body(payload));
    const a = await make(skin, "2026-11-10T09:00:00.000Z", { name: "Ion Popescu", lines: [{ sku: "SD40985", quantity: 1 }] });
    const b = await make(online, "2026-11-12T09:00:00.000Z", { name: "Ion Popescu", courier: "Posta", lines: [{ sku: "SD80939", quantity: 2 }, { sku: "SD40985", quantity: 3 }] });
    return { a, b };
  }

  test("întoarce clientul și comenzile din ambele pagini, cele mai noi întâi, cu produse, total și statut", async () => {
    const { a, b } = await seedHistory();

    const response = await get("/crm/api/clienti?telefon=069123456", await sessionOf("Manager"));

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({
      customer: { name: "Ion Popescu", phone: "37369123456" },
      orders: [
        {
          id: b.orderId, date: "2026-11-12", crmId: null, page: "Online",
          products: "Crema dragon ×2; Crema Avocado ×3", total: "1080.00", status: "1. Precomanda",
        },
        {
          id: a.orderId, date: "2026-11-10", crmId: null, page: "Skin Look",
          products: "Crema Avocado ×1", total: "270.00", status: "1. Precomanda",
        },
      ],
    });
    // Același telefon, scris în alt fel, dă același rezultat.
    const other = await get(`/crm/api/clienti?telefon=${encodeURIComponent("+373 69 123 456")}`, await sessionOf("diana"));
    expect(other.json<{ orders: unknown[] }>().orders).toHaveLength(2);
  });

  test("după import, comenzile au ID-ul CRM (S…/D…)", async () => {
    await seedHistory();
    fake.runIdScript(SKIN_ID, "S", 9101);
    fake.runIdScript(ONLINE_ID, "D", 9201);
    await runCrmImport(["--crm", "all", "--source", "sheets"], {
      pool,
      sheets: fake.api,
      spreadsheetIds: { skin: SKIN_ID, online: ONLINE_ID },
      now: () => NOW,
    });

    const response = await get("/crm/api/clienti?telefon=069123456", await sessionOf("Operator"));

    expect(response.json<{ orders: Array<{ crmId: string | null; page: string }> }>().orders.map((order) => [order.page, order.crmId])).toEqual([
      ["Online", "D9201"],
      ["Skin Look", "S9101"],
    ]);
  });

  test("cel mult 5 comenzi, cele mai noi; o comandă AI fără contact se găsește după ultimele 8 cifre", async () => {
    const who = operatorUser("Manager");
    for (let day = 1; day <= 6; day += 1) {
      await createCrmOrder({ pool, writer: realWriter, now: () => new Date(`2026-11-0${day}T09:00:00.000Z`) }, who, body());
    }
    await pool.query(
      `INSERT INTO orders (source, source_order_id, status, customer_name, customer_phone, delivery_address, page, channel,
                           created_by_type, created_by_id, occurred_at)
       VALUES ('F', 'meta:ai-1', 'pending_approval', 'Client AI', '+373 69 123 456', 'Str. AI', 'Skin Look', 'meta', 'ai', 'ai-order-approval',
               '2026-11-14T09:00:00.000Z')`,
    );
    await pool.query(
      `INSERT INTO order_lines (order_id, sku, product_name, quantity, unit_price, offer_total)
       SELECT id, 'SD40985', 'Crema Avocado', 1, 270, 270 FROM orders WHERE source = 'F'`,
    );

    const orders = (await get("/crm/api/clienti?telefon=069123456", await sessionOf("Manager"))).json<{
      orders: Array<{ date: string; status: string }>;
    }>().orders;

    expect(orders).toHaveLength(5);
    expect(orders.map((order) => order.date)).toEqual(["2026-11-14", "2026-11-06", "2026-11-05", "2026-11-04", "2026-11-03"]);
    expect(orders[0]?.status).toBe("pending_approval");
  });

  test("telefon necunoscut: `customer: null`; telefon invalid sau lipsă: 400; fără sesiune: 401", async () => {
    const session = await sessionOf("Manager");
    expect((await get("/crm/api/clienti?telefon=068000111", session)).json()).toEqual({ customer: null, orders: [] });
    const invalid = await get("/crm/api/clienti?telefon=123", session);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ status: "invalid_request", field: "telefon" });
    expect((await get("/crm/api/clienti", session)).statusCode).toBe(400);
    expect((await get("/crm/api/clienti?telefon=", session)).statusCode).toBe(400);
    expect((await get("/crm/api/clienti?telefon=069123456")).statusCode).toBe(401);
  });

  test("dreptul `customer.search_phone`: operatorul, apelurile și ownerul da; logistica, conținutul și contabilitatea 403", async () => {
    await seedHistory();
    for (const username of CAN_CREATE) {
      expect((await get("/crm/api/clienti?telefon=069123456", await sessionOf(username))).statusCode, username).toBe(200);
    }
    for (const username of CANNOT_CREATE) {
      const response = await get("/crm/api/clienti?telefon=069123456", await sessionOf(username));
      expect(response.statusCode, username).toBe(403);
      expect(response.body, username).not.toContain("37369123456");
    }
  });

  test("telefonul clientului apare numai cu includePhone", async () => {
    await seedHistory();
    expect((await searchCustomerByPhone(pool, "069123456", { includePhone: true })).customer?.phone).toBe("37369123456");
    const hidden = await searchCustomerByPhone(pool, "069123456", { includePhone: false });
    expect(hidden.customer).toEqual({ name: "Ion Popescu", phone: null });
    expect(JSON.stringify(hidden)).not.toContain("37369123456");
    await expect(searchCustomerByPhone(pool, "xyz", { includePhone: true })).rejects.toBeInstanceOf(CrmSearchError);
  });
});

describe("GET /crm/api/produse", () => {
  test("caută după SKU sau denumire, fără deosebire de majuscule, cu ofertele active", async () => {
    const session = await sessionOf("Manager");

    const byName = await get("/crm/api/produse?q=AVOCA", session);
    expect(byName.statusCode).toBe(200);
    expect(byName.json()).toEqual({
      products: [
        {
          sku: "SD40985",
          name: "Crema Avocado",
          offers: [
            { quantity: 1, price: "270.00", priceCents: 27000, deliveryIncluded: false },
            { quantity: 2, price: "470.00", priceCents: 47000, deliveryIncluded: true },
            { quantity: 3, price: "590.00", priceCents: 59000, deliveryIncluded: true },
          ],
        },
      ],
    });
    const bySku = await get("/crm/api/produse?q=sd8093", session);
    expect(bySku.json<{ products: Array<{ sku: string }> }>().products.map((product) => product.sku)).toEqual(["SD80939"]);
    const both = await get("/crm/api/produse?q=Crema", session);
    expect(both.json<{ products: Array<{ sku: string }> }>().products.map((product) => product.sku).sort()).toEqual(["SD40985", "SD80939"]);
  });

  test("produsele inactive sau fără ofertă nu apar; un text prea scurt sau cu jokere nu caută nimic", async () => {
    const session = await sessionOf("Manager");
    for (const query of ["Produs inactiv", "INACT", "Produs fără ofertă", "NOOFFER", "a", "", "%%", "__", "\\\\"]) {
      const result = await get(`/crm/api/produse?q=${encodeURIComponent(query)}`, session);
      expect(result.statusCode, query).toBe(200);
      expect(result.json<{ products: unknown[] }>().products, query).toEqual([]);
    }
    expect((await get("/crm/api/produse", session)).json()).toEqual({ products: [] });
  });

  test("cel mult 20 de rezultate", async () => {
    for (let index = 0; index < 25; index += 1) {
      const sku = `LIM-${String(index).padStart(2, "0")}`;
      await pool.query(`INSERT INTO products (sku, name, status, source_id) VALUES ($1, $2, 'active', 'test')`, [sku, `Produs limită ${index}`]);
      await pool.query(
        `INSERT INTO product_offers (sku, quantity, price, delivery_included, status, source_id) VALUES ($1, 1, 10, false, 'active', 'test')`,
        [sku],
      );
    }
    try {
      expect(await searchCatalogProducts(pool, "limită")).toHaveLength(20);
    } finally {
      await pool.query(`DELETE FROM product_offers WHERE sku LIKE 'LIM-%'`);
      await pool.query(`DELETE FROM products WHERE sku LIKE 'LIM-%'`);
    }
  });

  test("fără sesiune 401; fără dreptul de a crea comenzi 403", async () => {
    expect((await get("/crm/api/produse?q=Crema")).statusCode).toBe(401);
    for (const username of CANNOT_CREATE) {
      expect((await get("/crm/api/produse?q=Crema", await sessionOf(username))).statusCode, username).toBe(403);
    }
    for (const username of CAN_CREATE) {
      expect((await get("/crm/api/produse?q=Crema", await sessionOf(username))).statusCode, username).toBe(200);
    }
  });
});
