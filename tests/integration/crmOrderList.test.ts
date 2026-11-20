import { randomUUID } from "node:crypto";

import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { runCrmImport } from "../../scripts/crm-import.js";
import { createCrmOrderApi } from "../../src/crm/crmOrderApi.js";
import { getOrderDetail, listOrders } from "../../src/crm/crmOrderQueries.js";
import { createCrmSheetWriter, type CrmSheetWriter } from "../../src/crm/crmSheetWriter.js";
import { createCrmOrder, type CrmOrderUser } from "../../src/crm/orderCreation.js";
import { type CrmPermissionUser } from "../../src/crm/permissions.js";
import { createUserAuthenticator } from "../../src/dashboard/auth.js";
import { createCrmUserRepository } from "../../src/db/crmUserRepository.js";
import { buildApp } from "../../src/http/app.js";
import { ONLINE_HEADERS_READY, SKIN_HEADERS, createFakeSheets, crmDataRow } from "../helpers/fakeCrmSheets.js";
import {
  ENV_OWNER,
  TEST_ACCOUNTS,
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
const MISSING_ID = "99999999-9999-4999-8999-999999999999";

let database: TestDatabase;
let pool: Pool;
let app: FastifyInstance;
let fake: ReturnType<typeof createFakeSheets>;
let realWriter: CrmSheetWriter;

type Session = { cookie: string; token: string };

async function login(username: string, password: string): Promise<Session> {
  const csrf = await app.inject({ method: "GET", url: "/auth/csrf" });
  const cookie = String(csrf.headers["set-cookie"]).split(";", 1)[0]!;
  const token = csrf.json<{ csrfToken: string }>().csrfToken;
  const response = await app.inject({
    method: "POST",
    url: "/auth/login",
    headers: { cookie, "x-csrf-token": token },
    payload: { username, password },
  });
  expect(response.statusCode, username).toBe(200);
  const sessionCookie = String(response.headers["set-cookie"]).split(";", 1)[0]!;
  const fresh = await app.inject({ method: "GET", url: "/auth/csrf", headers: { cookie: sessionCookie } });
  return {
    cookie: fresh.headers["set-cookie"] === undefined ? sessionCookie : String(fresh.headers["set-cookie"]).split(";", 1)[0]!,
    token: fresh.json<{ csrfToken: string }>().csrfToken,
  };
}

const sessions = new Map<string, Session>();

async function sessionOf(username: string): Promise<Session> {
  const cached = sessions.get(username);
  if (cached !== undefined) return cached;
  const session = await login(username, username === ENV_OWNER.username ? ENV_OWNER.password : passwordOf(username));
  sessions.set(username, session);
  return session;
}

const get = (url: string, session?: Session) =>
  app.inject({ method: "GET", url, ...(session === undefined ? {} : { headers: { cookie: session.cookie } }) });

/** Pagina HTML cerută de un cont. */
async function page(username: string, url: string): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  const response = await get(url, await sessionOf(username));
  return { status: response.statusCode, body: response.body, headers: response.headers };
}

const ALL_ROLES = [...TEST_ACCOUNTS.map((account) => account.username), ENV_OWNER.username];
const OWNERS = ["owner-db", ENV_OWNER.username];
const BOTH_PAGES = ["Operator", "victor", "doina", "contabil"];
const WITH_PHONE = ["owner-db", ENV_OWNER.username, "Manager", "diana", "Operator", "victor"];
const WITHOUT_PHONE = ["doina", "contabil"];

/* ---------------------------------------------------------------------------------------------
 * Datele sintetice: șase comenzi cunoscute (câte două pagini + una fără pagină), cu nume și telefoane distincte.
 * ------------------------------------------------------------------------------------------- */

interface SeedOrder {
  source?: string;
  sourceOrderId?: string;
  status?: string;
  legacyStatus?: string | null;
  name: string;
  phone: string | null;
  address?: string | null;
  page: string | null;
  channel: string;
  createdByType?: string;
  createdById?: string | null;
  occurredAt: string;
  courier?: string | null;
  courierRaw?: string | null;
  contactId?: string | null;
  conversationId?: string | null;
  comment?: string | null;
  lines?: Array<{ sku: string; name: string; quantity: number; price: number }>;
  crm?: { source: "crm_skin" | "crm_online"; id: string; rows: number[] };
}

let sequence = 0;

async function seedOrder(order: SeedOrder): Promise<string> {
  sequence += 1;
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, status, legacy_status, customer_name, customer_phone, delivery_address, page, channel,
        created_by_type, created_by_id, occurred_at, courier, courier_raw, contact_id, conversation_id, comment)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13, $14, $15, $16, $17)
     RETURNING id`,
    [
      order.source ?? order.crm?.source ?? "crm_skin",
      order.sourceOrderId ?? `seed-${sequence}`,
      order.status ?? "pre_order",
      order.legacyStatus === undefined ? "1. Precomanda" : order.legacyStatus,
      order.name,
      order.phone,
      order.address === undefined ? "Str. Test 1, Chișinău" : order.address,
      order.page,
      order.channel,
      order.createdByType ?? "legacy",
      order.createdById ?? null,
      order.occurredAt,
      order.courier ?? null,
      order.courierRaw ?? null,
      order.contactId ?? null,
      order.conversationId ?? null,
      order.comment ?? null,
    ],
  );
  const id = inserted.rows[0]!.id;
  let lineNo = 0;
  for (const line of order.lines ?? [{ sku: "SD40985", name: "Crema Avocado", quantity: 1, price: 270 }]) {
    lineNo += 1;
    await pool.query(
      `INSERT INTO order_lines (order_id, line_no, sku, product_name, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, lineNo, line.sku, line.name, line.quantity, line.price],
    );
  }
  if (order.crm !== undefined) {
    await pool.query(
      `INSERT INTO legacy_import_records (source, source_order_id, order_id, source_fingerprint, raw)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        order.crm.source,
        order.crm.id,
        id,
        `fingerprint-${order.crm.id}`,
        JSON.stringify({
          crm: order.crm.source === "crm_skin" ? "skin" : "online",
          rows: order.crm.rows.map((row) => ({ row, cells: ["03.10.2026", order.crm!.id, "NU-AFISA-CELULELE"] })),
        }),
      ],
    );
  }
  return id;
}

interface Dataset {
  skinImported: string;
  skinForm: string;
  skinAi: string;
  onlineImported: string;
  onlineOrder: string;
  noPage: string;
  conversationId: string;
  contactId: string;
}

const NAMES = {
  skinImported: "Ion Popescu",
  skinForm: "Gheorghe Test",
  skinAi: "Maria Ionescu",
  onlineImported: "Elena Rusu",
  onlineOrder: "Vasile Cebotari",
  noPage: "Pagina Lipsă",
};
const PHONES = ["069123456", "60777888", "69 555 666", "068111222", "079333444", "060000999"];
const SKIN_NAMES = [NAMES.skinImported, NAMES.skinForm, NAMES.skinAi];
const ONLINE_NAMES = [NAMES.onlineImported, NAMES.onlineOrder];
const ALL_NAMES = [...SKIN_NAMES, ...ONLINE_NAMES, NAMES.noPage];

const accountId = async (username: string): Promise<string> =>
  (await pool.query<{ id: string }>("SELECT id FROM crm_users WHERE username = $1", [username])).rows[0]!.id;

async function seedDataset(): Promise<Dataset> {
  const contact = await pool.query<{ id: string }>(
    `INSERT INTO contacts (display_name, phone) VALUES ('Maria Ionescu', '+373 69 555 666') RETURNING id`,
  );
  const contactId = contact.rows[0]!.id;
  const conversation = await pool.query<{ id: string }>(`INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id`, [contactId]);
  const conversationId = conversation.rows[0]!.id;

  const skinImported = await seedOrder({
    name: NAMES.skinImported,
    phone: "069123456",
    page: "Skin Look",
    channel: "F",
    occurredAt: "2026-11-10T00:00:00+02:00",
    status: "handed_to_courier_legacy",
    legacyStatus: "3. Livrat",
    courier: "qcn",
    courierRaw: "Victor",
    lines: [
      { sku: "SD40985", name: "Crema Avocado", quantity: 2, price: 235 },
      { sku: "SD80939", name: "Crema dragon", quantity: 1, price: 289 },
    ],
    crm: { source: "crm_skin", id: "S9101", rows: [5165] },
  });

  const formUser: CrmOrderUser = { id: await accountId("Manager"), username: "Manager", role: "operator", page: "Skin Look", active: true };
  const created = await createCrmOrder({ pool, writer: realWriter, now: () => new Date("2026-11-12T10:00:00.000Z") }, formUser, {
    idempotencyKey: `seed-form-${randomUUID()}`,
    phone: "060777888",
    name: NAMES.skinForm,
    address: "Str. Formular 5, Chișinău",
    courier: "NP adresa",
    source: "F",
    comment: "Sună după ora 18",
    lines: [{ sku: "SD40985", quantity: 2 }],
  });

  const skinAi = await seedOrder({
    source: "F",
    sourceOrderId: "meta:ai-1",
    status: "pending_approval",
    legacyStatus: null,
    name: NAMES.skinAi,
    phone: "+373 69 555 666",
    page: "Skin Look",
    channel: "meta",
    createdByType: "ai",
    createdById: "ai-order-approval",
    occurredAt: "2026-11-14T09:00:00+02:00",
    contactId,
    conversationId,
    lines: [{ sku: "SD40985", name: "Crema Avocado", quantity: 1, price: 270 }],
  });

  const onlineImported = await seedOrder({
    name: NAMES.onlineImported,
    phone: "068111222",
    page: "Online",
    channel: "I",
    occurredAt: "2026-11-11T00:00:00+02:00",
    courier: "nova_post",
    courierRaw: "NP adresa",
    crm: { source: "crm_online", id: "D1856", rows: [1856] },
  });
  const onlineOrder = await seedOrder({
    name: NAMES.onlineOrder,
    phone: "079333444",
    page: "Online",
    channel: "T",
    occurredAt: "2026-11-13T00:00:00+02:00",
    status: "cancelled",
    legacyStatus: "4. Anulat",
    courier: "posta_moldovei",
    courierRaw: "Posta",
  });
  const noPage = await seedOrder({
    name: NAMES.noPage,
    phone: "060000999",
    page: null,
    channel: "L",
    occurredAt: "2026-11-09T00:00:00+02:00",
    legacyStatus: "DE VALIDAT",
  });

  // O comandă din formular are un istoric de statusuri: cel de la creare și cel de după o schimbare.
  await pool.query(`UPDATE orders SET status = 'on_hold' WHERE id = $1`, [created.orderId]);
  return { skinImported, skinForm: created.orderId, skinAi, onlineImported, onlineOrder, noPage, conversationId, contactId };
}

const rowCount = (html: string): number => html.split('href="/crm/comenzi/').length - 1;
const namesIn = (html: string): string[] => ALL_NAMES.filter((name) => html.includes(name));
const decodeAmp = (value: string): string => value.replace(/&amp;/g, "&");
const withoutForm = (html: string): string => html.replace(/<form[\s\S]*?<\/form>/, "");

beforeAll(async () => {
  database = await createTestDatabase("orderlist");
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
      crmOrders: createCrmOrderApi({ pool, writer: realWriter, now: () => NOW }),
    } as never,
  });
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app.close();
  await database.drop();
}, 60_000);

let data: Dataset;

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE orders, contacts, conversations, payments, audit_log, exceptions CASCADE");
  await pool.query("UPDATE crm_users SET active = true");
  fake.sheet(SKIN_ID).rows.length = 0;
  fake.sheet(ONLINE_ID).rows.length = 0;
  fake.calls.length = 0;
  fake.writes.length = 0;
  data = await seedDataset();
});

describe("autentificarea și legăturile", () => {
  test("fără sesiune: redirect la login, atât pe listă, cât și pe fișă", async () => {
    for (const url of ["/crm/comenzi", `/crm/comenzi?q=Ion`, `/crm/comenzi/${data.skinImported}`, `/crm/comenzi/${MISSING_ID}`, "/crm/comenzi/nu-e-uuid"]) {
      const response = await get(url);
      expect(response.statusCode, url).toBe(302);
      expect(response.headers.location, url).toBe("/auth/login");
    }
  });

  test("un cont dezactivat pierde accesul la listă imediat", async () => {
    const session = await sessionOf("Manager");
    expect((await get("/crm/comenzi", session)).statusCode).toBe(200);
    await pool.query("UPDATE crm_users SET active = false WHERE username = 'Manager'");
    const redirected = await get("/crm/comenzi", session);
    expect(redirected.statusCode).toBe(302);
    expect(redirected.headers.location).toBe("/auth/login");
    sessions.delete("Manager");
  });

  test("pagina de start arată link-ul „Comenzi” la toate cele șase roluri", async () => {
    for (const username of ALL_ROLES) {
      const response = await page(username, "/crm");
      expect(response.status, username).toBe(200);
      expect(response.body, username).toContain('<a href="/crm/comenzi">Comenzi</a>');
    }
  });

  test("fără `crmOrders` rutele listei nu se înregistrează", async () => {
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
    expect((await bare.inject({ method: "GET", url: "/crm/comenzi" })).statusCode).toBe(404);
    expect((await bare.inject({ method: "GET", url: `/crm/comenzi/${data.skinImported}` })).statusCode).toBe(404);
    await bare.close();
  });
});

describe("GET /crm/comenzi: fiecare rol", () => {
  test("răspunsul e HTML fără cache", async () => {
    for (const username of ALL_ROLES) {
      const response = await page(username, "/crm/comenzi");
      expect(response.status, username).toBe(200);
      expect(String(response.headers["content-type"]), username).toContain("text/html");
      expect(response.headers["cache-control"], username).toBe("no-store");
      expect(response.body, username).toContain("<h1>Comenzi</h1>");
    }
  });

  test("operatorul Skin vede numai comenzile Skin, operatorul Online numai pe cele Online", async () => {
    const skin = (await page("Manager", "/crm/comenzi")).body;
    expect(namesIn(skin).sort()).toEqual([...SKIN_NAMES].sort());
    expect(rowCount(skin)).toBe(3);
    expect(skin).not.toContain("D1856");
    const online = (await page("diana", "/crm/comenzi")).body;
    expect(namesIn(online).sort()).toEqual([...ONLINE_NAMES].sort());
    expect(rowCount(online)).toBe(2);
    expect(online).not.toContain("S9101");
  });

  test("operatorul Skin nu vede comenzi Online nici prin filtru, nici prin căutare, nici prin pagina următoare", async () => {
    for (const url of [
      "/crm/comenzi?pagina=Online",
      "/crm/comenzi?pagina=Online&status=1.%20Precomanda",
      "/crm/comenzi?q=D1856",
      "/crm/comenzi?q=Elena",
      "/crm/comenzi?q=068111222",
      "/crm/comenzi?sursa=I",
      "/crm/comenzi?curier=nova_post&pagina=Online",
      "/crm/comenzi?p=1&pagina=Online",
    ]) {
      const response = await page("Manager", url);
      expect(response.status, url).toBe(200);
      const rest = withoutForm(response.body);
      expect(namesIn(rest).filter((name) => ONLINE_NAMES.includes(name) || name === NAMES.noPage), url).toEqual([]);
      expect(rest, url).not.toContain("D1856");
      expect(rest, url).not.toContain("068111222");
      expect(rowCount(rest), url).toBeLessThanOrEqual(3);
    }
    // Pagina cerută e a ei: filtrul funcționează.
    expect(rowCount((await page("Manager", "/crm/comenzi?pagina=Skin%20Look")).body)).toBe(3);
    // Operatorul Online în oglindă.
    const mirror = await page("diana", "/crm/comenzi?pagina=Skin%20Look");
    expect(rowCount(mirror.body)).toBe(0);
    expect(mirror.body).toContain("Nicio comandă găsită.");
    for (const name of SKIN_NAMES) expect(mirror.body).not.toContain(name);
  });

  test("apelurile, logistica, conținutul și contabilitatea văd ambele pagini, dar nu comenzile fără pagină", async () => {
    for (const username of BOTH_PAGES) {
      const html = (await page(username, "/crm/comenzi")).body;
      expect(namesIn(html).sort(), username).toEqual([...SKIN_NAMES, ...ONLINE_NAMES].sort());
      expect(rowCount(html), username).toBe(5);
      expect(html, username).not.toContain(NAMES.noPage);
      // Nici prin filtru sau căutare.
      expect(rowCount((await page(username, "/crm/comenzi?q=Lips")).body), username).toBe(0);
      expect(rowCount((await page(username, "/crm/comenzi?status=DE%20VALIDAT")).body), username).toBe(0);
    }
  });

  test("ownerul (din baza de date și din env) vede toate comenzile, inclusiv pe cea fără pagină", async () => {
    for (const username of OWNERS) {
      const html = (await page(username, "/crm/comenzi")).body;
      expect(namesIn(html).sort(), username).toEqual([...ALL_NAMES].sort());
      expect(rowCount(html), username).toBe(6);
      expect(rowCount((await page(username, "/crm/comenzi?q=Lips")).body), username).toBe(1);
    }
  });

  test("cele mai noi comenzi sunt primele", async () => {
    const html = (await page("owner-db", "/crm/comenzi")).body;
    const order = [NAMES.skinAi, NAMES.onlineOrder, NAMES.skinForm, NAMES.onlineImported, NAMES.skinImported, NAMES.noPage];
    const positions = order.map((name) => html.indexOf(name));
    expect(positions.every((position) => position > -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  test("rândul are data în ora Chișinăului, ID-ul CRM, sursa, produsele pe scurt, totalul, statusul, curierul și pagina", async () => {
    const html = (await page("owner-db", "/crm/comenzi")).body;
    const rowOf = (name: string): string => {
      const start = html.lastIndexOf("<tr>", html.indexOf(name));
      return html.slice(start, html.indexOf("</tr>", start));
    };
    const imported = rowOf(NAMES.skinImported);
    for (const cell of ["2026-11-10 00:00", "S9101", "F", "Crema Avocado ×2; Crema dragon ×1", "759.00 MDL", "3. Livrat", "Victor", "Skin Look"]) {
      expect(imported, cell).toContain(`<td>${cell}</td>`);
    }
    expect(imported).toContain(`href="/crm/comenzi/${data.skinImported}"`);
    // Comanda din formular: ora e cea din bază (Chișinău = UTC+2 în noiembrie), statusul legacy, curierul din codul canonic.
    const form = rowOf(NAMES.skinForm);
    for (const cell of ["2026-11-12 12:00", "1. Precomanda", "Gheorghe Test", "470.00 MDL"]) expect(form, cell).toContain(`<td>${cell}</td>`);
    // Comanda AI nu are statut legacy: se arată statusul din Data Core; nu are ID CRM.
    const ai = rowOf(NAMES.skinAi);
    expect(ai).toContain("<td>pending_approval</td>");
    expect(ai).toContain("<td>meta</td>");
    expect(ai).toContain("<td>—</td>");
    // Fără curier: „—”; cu cod canonic și fără nume din foaie: numele curierului.
    expect(rowOf(NAMES.noPage)).toContain("<td>—</td>");
    await pool.query("UPDATE orders SET courier_raw = NULL WHERE id = $1", [data.onlineImported]);
    const renamed = (await page("owner-db", "/crm/comenzi")).body;
    expect(renamed).toContain("<td>Nova Post</td>");
  });

  test("produsele unei comenzi cu multe linii se scurtează cu „+N”", async () => {
    const id = await seedOrder({
      name: "Client Multe Linii",
      phone: "061000111",
      page: "Skin Look",
      channel: "F",
      occurredAt: "2026-11-15T12:00:00+02:00",
      lines: [1, 2, 3, 4, 5].map((n) => ({ sku: `SKU-${n}`, name: `Produs ${n}`, quantity: n, price: 10 })),
    });
    const html = (await page("owner-db", "/crm/comenzi")).body;
    expect(html).toContain("Produs 1 ×1; Produs 2 ×2; Produs 3 ×3 +2");
    expect(html).not.toContain("Produs 4 ×4");
    expect(html).toContain(`href="/crm/comenzi/${id}"`);
  });
});

describe("GET /crm/comenzi: telefonul", () => {
  test("rolurile cu `order.view_phone` văd coloana Telefon și numerele", async () => {
    for (const username of WITH_PHONE) {
      const html = (await page(username, "/crm/comenzi")).body;
      expect(html, username).toMatch(/<th[^>]*>Telefon<\/th>/);
      expect(html, username).toContain(username === "diana" ? "<td>068111222</td>" : "<td>069123456</td>");
    }
  });

  test("conținutul și contabilitatea nu primesc deloc telefonul în HTML", async () => {
    for (const username of WITHOUT_PHONE) {
      const response = await page(username, "/crm/comenzi");
      expect(response.status, username).toBe(200);
      expect(response.body, username).not.toMatch(/Telefon/);
      for (const phone of PHONES) expect(response.body, `${username} ${phone}`).not.toContain(phone);
      // Restul listei rămâne.
      expect(response.body, username).toContain(NAMES.skinImported);
    }
  });

  test("căutarea după telefon e ignorată, cu mesaj, la conturile fără `order.view_phone`: nu se poate afla cine are un număr", async () => {
    for (const username of WITHOUT_PHONE) {
      const response = await page(username, "/crm/comenzi?q=069123456");
      expect(response.status, username).toBe(200);
      expect(response.body, username).toContain("Căutarea după telefon nu este disponibilă");
      // Lista nu e filtrată după telefon: arată aceleași comenzi ca fără căutare, nu doar pe cea găsită.
      expect(rowCount(response.body), username).toBe(5);
      for (const phone of PHONES) expect(response.body, `${username} ${phone}`).not.toContain(phone);
    }
    // Căutarea după nume rămâne.
    expect(rowCount((await page("doina", "/crm/comenzi?q=popescu")).body)).toBe(1);
  });
});

describe("GET /crm/comenzi: filtrele", () => {
  const owner = "owner-db";
  const names = async (url: string): Promise<string[]> => namesIn((await page(owner, url)).body).sort();

  test("`de` și `pana`: zile întregi în ora Chișinăului, capetele incluse", async () => {
    expect(await names("/crm/comenzi?de=2026-11-12")).toEqual([NAMES.skinForm, NAMES.skinAi, NAMES.onlineOrder].sort());
    expect(await names("/crm/comenzi?pana=2026-11-10")).toEqual([NAMES.skinImported, NAMES.noPage].sort());
    expect(await names("/crm/comenzi?de=2026-11-11&pana=2026-11-13")).toEqual([NAMES.onlineImported, NAMES.skinForm, NAMES.onlineOrder].sort());
    // Comanda din 10.11 00:00 (Chișinău) = 09.11 22:00 UTC: intră în ziua 10, nu în ziua 9.
    expect(await names("/crm/comenzi?de=2026-11-10&pana=2026-11-10")).toEqual([NAMES.skinImported]);
    expect(await names("/crm/comenzi?de=2026-11-09&pana=2026-11-09")).toEqual([NAMES.noPage]);
    expect(await names("/crm/comenzi?de=2026-11-15")).toEqual([]);
    expect(await names("/crm/comenzi?de=2026-11-14&pana=2026-11-14")).toEqual([NAMES.skinAi]);
  });

  test("`pagina`", async () => {
    expect(await names("/crm/comenzi?pagina=Online")).toEqual([...ONLINE_NAMES].sort());
    expect(await names("/crm/comenzi?pagina=Skin%20Look")).toEqual([...SKIN_NAMES].sort());
    expect(await names("/crm/comenzi?pagina=Skin+Look")).toEqual([...SKIN_NAMES].sort());
  });

  test("`status`: statusul legacy dacă există, altfel cel din Data Core; fără deosebire de majuscule", async () => {
    expect(await names("/crm/comenzi?status=3.%20Livrat")).toEqual([NAMES.skinImported]);
    expect(await names("/crm/comenzi?status=3.%20livrat")).toEqual([NAMES.skinImported]);
    expect(await names("/crm/comenzi?status=pending_approval")).toEqual([NAMES.skinAi]);
    expect(await names("/crm/comenzi?status=4.%20Anulat")).toEqual([NAMES.onlineOrder]);
    expect(await names("/crm/comenzi?status=1.%20Precomanda")).toEqual([NAMES.skinForm, NAMES.onlineImported].sort());
    // Statusul din Data Core al unei comenzi cu statut legacy nu se potrivește (se compară ce se vede în listă).
    expect(await names("/crm/comenzi?status=handed_to_courier_legacy")).toEqual([]);
  });

  test("`sursa`: canalul comenzii, fără deosebire de majuscule", async () => {
    expect(await names("/crm/comenzi?sursa=F")).toEqual([NAMES.skinImported, NAMES.skinForm].sort());
    expect(await names("/crm/comenzi?sursa=f")).toEqual([NAMES.skinImported, NAMES.skinForm].sort());
    expect(await names("/crm/comenzi?sursa=meta")).toEqual([NAMES.skinAi]);
    expect(await names("/crm/comenzi?sursa=I")).toEqual([NAMES.onlineImported]);
    expect(await names("/crm/comenzi?sursa=T")).toEqual([NAMES.onlineOrder]);
    expect(await names("/crm/comenzi?sursa=Z")).toEqual([]);
  });

  test("`curier`: codul canonic din Data Core", async () => {
    expect(await names("/crm/comenzi?curier=qcn")).toEqual([NAMES.skinImported]);
    expect(await names("/crm/comenzi?curier=nova_post")).toEqual([NAMES.skinForm, NAMES.onlineImported].sort());
    expect(await names("/crm/comenzi?curier=posta_moldovei")).toEqual([NAMES.onlineOrder]);
    expect(await names("/crm/comenzi?curier=fan_courier")).toEqual([]);
  });

  test("`q`: după ID din foaie (S/D), cu litere mici sau mari", async () => {
    expect(await names("/crm/comenzi?q=S9101")).toEqual([NAMES.skinImported]);
    expect(await names("/crm/comenzi?q=s9101")).toEqual([NAMES.skinImported]);
    expect(await names("/crm/comenzi?q=D1856")).toEqual([NAMES.onlineImported]);
    expect(await names("/crm/comenzi?q=S9999")).toEqual([]);
    // ID-ul se potrivește exact, nu prin prefix.
    expect(await names("/crm/comenzi?q=S910")).toEqual([]);
  });

  test("`q`: după nume, o parte din nume, fără deosebire de majuscule; jokerii din text nu se comportă ca jokere", async () => {
    expect(await names("/crm/comenzi?q=popescu")).toEqual([NAMES.skinImported]);
    expect(await names("/crm/comenzi?q=ION%20POP")).toEqual([NAMES.skinImported]);
    expect(await names("/crm/comenzi?q=Ion")).toEqual([NAMES.skinImported, NAMES.skinAi].sort());
    expect(await names("/crm/comenzi?q=%25")).toEqual([]);
    expect(await names("/crm/comenzi?q=_")).toEqual([]);
    expect(await names("/crm/comenzi?q=%5C")).toEqual([]);
    expect(await names("/crm/comenzi?q=Nimeni")).toEqual([]);
  });

  test("`q`: după telefon, în orice scriere, și la comenzile fără contact (ultimele 8 cifre) și la cele legate de contact", async () => {
    for (const phone of ["069123456", "+37369123456", "37369123456", "069-123-456", "+373%2069%20123%20456"]) {
      expect(await names(`/crm/comenzi?q=${phone.replace("+", "%2B")}`), phone).toEqual([NAMES.skinImported]);
    }
    // Comanda AI: telefonul ei stă scris „+373 69 555 666”, iar contactul are același număr.
    expect(await names("/crm/comenzi?q=069555666")).toEqual([NAMES.skinAi]);
    expect(await names("/crm/comenzi?q=068111222")).toEqual([NAMES.onlineImported]);
    expect(await names("/crm/comenzi?q=069999999")).toEqual([]);
    // Un contact cu telefonul găsit atrage comanda legată de el, chiar dacă telefonul comenzii e altul.
    await pool.query("UPDATE orders SET customer_phone = '060123123' WHERE id = $1", [data.skinAi]);
    expect(await names("/crm/comenzi?q=069555666")).toEqual([NAMES.skinAi]);
  });

  test("filtrele se combină", async () => {
    expect(await names("/crm/comenzi?pagina=Skin%20Look&sursa=F&curier=nova_post")).toEqual([NAMES.skinForm]);
    expect(await names("/crm/comenzi?pagina=Online&de=2026-11-12")).toEqual([NAMES.onlineOrder]);
    expect(await names("/crm/comenzi?pagina=Skin%20Look&q=ion&status=pending_approval")).toEqual([NAMES.skinAi]);
    expect(await names("/crm/comenzi?pagina=Online&q=Ion")).toEqual([]);
  });

  test("valorile invalide se ignoră cu mesaj, fără 500", async () => {
    const response = await page(owner, "/crm/comenzi?de=2026-02-30&pana=maine&pagina=Altceva&curier=Victor&q=123&p=abc&status=a%00b");
    expect(response.status).toBe(200);
    expect(rowCount(response.body)).toBe(6);
    expect(response.body.match(/class="crm-notice"/g)).toHaveLength(7);
    for (const message of ["Data „de la” nu este validă", "Data „până la” nu este validă", "Pagina CRM din filtru nu este validă", "Curierul din filtru nu este valid", "Telefonul din căutare nu este valid", "Numărul paginii nu este valid", "Statusul din filtru nu este valid"]) {
      expect(response.body, message).toContain(message);
    }
    // Valoarea tastată nu se repetă în mesaje.
    expect(response.body).not.toContain("2026-02-30");
    // Filtrele valide dintre cele invalide rămân.
    const mixed = await page(owner, "/crm/comenzi?de=nu-e-data&pagina=Online");
    expect(mixed.status).toBe(200);
    expect(rowCount(mixed.body)).toBe(2);
    expect(mixed.body).toContain("Data „de la” nu este validă");
    // Cereri ciudate nu dau 500.
    for (const url of ["/crm/comenzi?q=%00", "/crm/comenzi?q[]=a&q[]=b", "/crm/comenzi?de=a&de=b", "/crm/comenzi?p=99999999999999999999", "/crm/comenzi?q=%E0%A4%A", "/crm/comenzi?status=" + "x".repeat(5000)]) {
      const strange = await page(owner, url);
      expect(strange.status, url).toBeLessThan(500);
    }
  });

  test("textul tastat în filtre nu poate injecta HTML sau SQL", async () => {
    const html = (await page(owner, `/crm/comenzi?status=${encodeURIComponent('"><script>alert(1)</script>')}&q=${encodeURIComponent("'; DROP TABLE orders; --")}`)).body;
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect((await pool.query("SELECT count(*)::int AS count FROM orders")).rows[0].count).toBe(6);
  });
});

describe("GET /crm/comenzi: paginarea", () => {
  beforeEach(async () => {
    await pool.query(
      `INSERT INTO orders (source, source_order_id, status, customer_name, customer_phone, page, channel, created_by_type, occurred_at)
       SELECT 'crm_skin', 'bulk-' || n, 'pre_order', 'Client Bulk ' || lpad(n::text, 3, '0'), '06' || lpad(n::text, 7, '0'), 'Skin Look', 'F', 'legacy',
              '2026-10-01T10:00:00+03:00'::timestamptz + (n || ' minutes')::interval
       FROM generate_series(1, 120) AS n`,
    );
  });

  test("50 pe pagină, cele mai noi primele, cu „următoarea” și „anterioara” care păstrează filtrele", async () => {
    // Filtrul Skin Look: 123 de comenzi = cele 3 ale datasetului (noiembrie) + 120 în bloc (octombrie), deci 50 + 50 + 23.
    const first = (await page("owner-db", "/crm/comenzi?pagina=Skin%20Look")).body;
    expect(rowCount(first)).toBe(50);
    expect(first).toContain("Pagina următoare");
    expect(first).not.toContain("Pagina anterioară");
    // Primele sunt cele 3 din noiembrie (cele mai noi), apoi cele din bloc, de la cea mai nouă (120) în jos.
    expect(first.indexOf(NAMES.skinAi)).toBeLessThan(first.indexOf(NAMES.skinForm));
    expect(first.indexOf(NAMES.skinImported)).toBeLessThan(first.indexOf("Client Bulk 120"));
    expect(first.indexOf("Client Bulk 120")).toBeLessThan(first.indexOf("Client Bulk 074"));
    expect(first).toContain("Client Bulk 074");
    expect(first).not.toContain("Client Bulk 073");

    const nextHref = decodeAmp(/<a rel="next" href="([^"]+)"/.exec(first)![1]!);
    expect(nextHref).toBe("/crm/comenzi?pagina=Skin+Look&p=2");
    const second = (await page("owner-db", nextHref)).body;
    expect(rowCount(second)).toBe(50);
    expect(second).toContain("Pagina anterioară");
    expect(second).toContain("Pagina următoare");
    expect(second).toContain("Client Bulk 073");
    expect(second).toContain("Client Bulk 024");
    expect(second).not.toContain("Client Bulk 074");
    expect(second).not.toContain("Client Bulk 023");
    expect(second).toContain("Pagina 2");

    const nextOfSecond = decodeAmp(/<a rel="next" href="([^"]+)"/.exec(second)![1]!);
    const third = (await page("owner-db", nextOfSecond)).body;
    expect(rowCount(third)).toBe(23);
    expect(third).toContain("Client Bulk 023");
    expect(third).toContain("Client Bulk 001");
    expect(third).not.toContain("Pagina următoare");
    const prevHref = decodeAmp(/<a rel="prev" href="([^"]+)"/.exec(third)![1]!);
    expect(prevHref).toBe("/crm/comenzi?pagina=Skin+Look&p=2");
    expect(rowCount((await page("owner-db", prevHref)).body)).toBe(50);
    const backToFirst = decodeAmp(/<a rel="prev" href="([^"]+)"/.exec(second)![1]!);
    expect(backToFirst).toBe("/crm/comenzi?pagina=Skin+Look");

    // Pe a patra pagină nu mai e nimic, dar legătura înapoi rămâne.
    const fourth = await page("owner-db", "/crm/comenzi?pagina=Skin%20Look&p=4");
    expect(fourth.status).toBe(200);
    expect(rowCount(fourth.body)).toBe(0);
    expect(fourth.body).toContain("Nicio comandă găsită.");
    expect(fourth.body).toContain("Pagina anterioară");
  });

  test("exact 100 de rezultate: a doua pagină are 50 de rânduri și nu oferă o pagină următoare goală", async () => {
    await pool.query(
      `INSERT INTO orders (source, source_order_id, status, customer_name, page, channel, created_by_type, occurred_at)
       SELECT 'crm_skin', 'exact-' || n, 'pre_order', 'Exact Suta ' || n, 'Skin Look', 'F', 'legacy', '2026-09-01T10:00:00+03:00'::timestamptz + (n || ' minutes')::interval
       FROM generate_series(1, 100) AS n`,
    );
    const first = (await page("owner-db", "/crm/comenzi?q=Exact%20Suta")).body;
    expect(rowCount(first)).toBe(50);
    expect(first).toContain("Pagina următoare");
    const second = (await page("owner-db", "/crm/comenzi?q=Exact%20Suta&p=2")).body;
    expect(rowCount(second)).toBe(50);
    expect(second).toContain("Pagina anterioară");
    expect(second).not.toContain("Pagina următoare");
    // Exact 50: o singură pagină, fără legături.
    const single = (await page("owner-db", "/crm/comenzi?q=Exact%20Suta%201")).body;
    expect(rowCount(single)).toBe(12);
    await pool.query("DELETE FROM orders WHERE source_order_id LIKE 'exact-%' AND source_order_id NOT IN (SELECT 'exact-' || n FROM generate_series(1, 50) AS n)");
    const fifty = (await page("owner-db", "/crm/comenzi?q=Exact%20Suta")).body;
    expect(rowCount(fifty)).toBe(50);
    expect(fifty).not.toContain("Pagina următoare");
    expect(fifty).not.toContain("Pagina anterioară");
  });

  test("paginile nu repetă și nu pierd comenzi: reuniunea celor trei pagini e tot setul, o singură dată", async () => {
    const seen: string[] = [];
    for (const p of [1, 2, 3]) {
      const html = (await page("owner-db", `/crm/comenzi?p=${p}`)).body;
      for (const match of html.matchAll(/href="\/crm\/comenzi\/([0-9a-f-]{36})"/g)) seen.push(match[1]!);
    }
    expect(seen).toHaveLength(126);
    expect(new Set(seen).size).toBe(126);
  });

  test("paginarea și căutarea împreună: rezultatele filtrate se paginează", async () => {
    const html = (await page("owner-db", "/crm/comenzi?q=Bulk")).body;
    expect(rowCount(html)).toBe(50);
    const nextHref = decodeAmp(/<a rel="next" href="([^"]+)"/.exec(html)![1]!);
    expect(nextHref).toBe("/crm/comenzi?q=Bulk&p=2");
    const third = (await page("owner-db", "/crm/comenzi?q=Bulk&p=3")).body;
    expect(rowCount(third)).toBe(20);
    expect(third).not.toContain("Pagina următoare");
  });

  test("operatorul paginează numai comenzile paginii lui", async () => {
    await pool.query(
      `INSERT INTO orders (source, source_order_id, status, customer_name, page, channel, created_by_type, occurred_at)
       SELECT 'crm_online', 'bulk-online-' || n, 'pre_order', 'Client Online ' || n, 'Online', 'I', 'legacy', '2026-10-02T10:00:00+03:00'::timestamptz + (n || ' minutes')::interval
       FROM generate_series(1, 60) AS n`,
    );
    const seen: string[] = [];
    for (const p of [1, 2, 3, 4]) {
      const html = (await page("Manager", `/crm/comenzi?p=${p}`)).body;
      expect(html).not.toContain("Client Online");
      for (const match of html.matchAll(/href="\/crm\/comenzi\/([0-9a-f-]{36})"/g)) seen.push(match[1]!);
    }
    expect(seen).toHaveLength(123);
  });
});

describe("GET /crm/comenzi/:id: acces", () => {
  test("ID inexistent sau care nu e UUID: 404 HTML", async () => {
    for (const id of [MISSING_ID, "nu-e-uuid", "123", "%27%20OR%201%3D1%20--", "00000000-0000-0000-0000-00000000000g"]) {
      const response = await page("owner-db", `/crm/comenzi/${id}`);
      expect(response.status, id).toBe(404);
      expect(String(response.headers["content-type"]), id).toContain("text/html");
      expect(response.body, id).toContain("Comanda nu a fost găsită.");
      expect(response.body, id).toContain('<a href="/crm/comenzi">Înapoi la listă</a>');
    }
    // 404 și pentru conturile fără drept pe pagină: ID-ul inexistent nu dă nimic.
    expect((await page("Manager", `/crm/comenzi/${MISSING_ID}`)).status).toBe(404);
  });

  test("operatorul pe pagina cealaltă primește 403 HTML, fără date din comandă", async () => {
    const foreignForSkin = await page("Manager", `/crm/comenzi/${data.onlineImported}`);
    expect(foreignForSkin.status).toBe(403);
    expect(String(foreignForSkin.headers["content-type"])).toContain("text/html");
    expect(foreignForSkin.body).toContain("Acces refuzat");
    for (const secret of ["Elena Rusu", "068111222", "D1856", "Crema"]) expect(foreignForSkin.body).not.toContain(secret);
    const foreignForOnline = await page("diana", `/crm/comenzi/${data.skinImported}`);
    expect(foreignForOnline.status).toBe(403);
    for (const secret of ["Ion Popescu", "069123456", "S9101"]) expect(foreignForOnline.body).not.toContain(secret);
    // Pe pagina ei, operatorul o vede.
    expect((await page("Manager", `/crm/comenzi/${data.skinImported}`)).status).toBe(200);
    expect((await page("diana", `/crm/comenzi/${data.onlineImported}`)).status).toBe(200);
  });

  test("comanda fără pagină o vede numai ownerul; restul primesc 403", async () => {
    for (const username of OWNERS) {
      const response = await page(username, `/crm/comenzi/${data.noPage}`);
      expect(response.status, username).toBe(200);
      expect(response.body, username).toContain(NAMES.noPage);
      expect(response.body, username).toContain("fără pagină");
    }
    for (const username of ["Manager", "diana", ...BOTH_PAGES]) {
      const response = await page(username, `/crm/comenzi/${data.noPage}`);
      expect(response.status, username).toBe(403);
      expect(response.body, username).not.toContain(NAMES.noPage);
    }
  });

  test("toate rolurile fără restricții de pagină văd comenzile ambelor pagini", async () => {
    for (const username of [...OWNERS, ...BOTH_PAGES]) {
      for (const id of [data.skinImported, data.skinForm, data.skinAi, data.onlineImported, data.onlineOrder]) {
        expect((await page(username, `/crm/comenzi/${id}`)).status, `${username} ${id}`).toBe(200);
      }
    }
  });

  test("răspunsul e HTML fără cache", async () => {
    const response = await page("Manager", `/crm/comenzi/${data.skinImported}`);
    expect(response.status).toBe(200);
    expect(String(response.headers["content-type"])).toContain("text/html");
    expect(response.headers["cache-control"]).toBe("no-store");
  });
});

describe("GET /crm/comenzi/:id: comanda importată cu ID S", () => {
  test("fișa arată comanda, clientul, produsele, istoricul, foaia și rândul", async () => {
    const html = (await page("Manager", `/crm/comenzi/${data.skinImported}`)).body;
    for (const text of [
      data.skinImported,
      "S9101",
      "2026-11-10 00:00",
      "Skin Look",
      "Import din foaie (crm_skin)",
      "Preluată din foaie (legacy)",
      "Ion Popescu",
      "069123456",
      "Str. Test 1, Chișinău",
      "Crema Avocado",
      "SD40985",
      "235.00",
      "470.00",
      "Crema dragon",
      "289.00",
      "759.00 MDL",
      "3. Livrat",
      "handed_to_courier_legacy",
      "(creată) → handed_to_courier_legacy",
      "CRM Skin",
      "5165",
      "nu se aplică",
      "Victor",
    ]) {
      expect(html, text).toContain(text);
    }
    // Celulele rândului din foaie nu se arată.
    expect(html).not.toContain("NU-AFISA-CELULELE");
    // Fără conversație, apeluri, plată: „Fără date încă”.
    expect(html).toContain("Fără date încă");
  });

  test("comanda online importată arată foaia CRM Online și rândul ei", async () => {
    const html = (await page("diana", `/crm/comenzi/${data.onlineImported}`)).body;
    for (const text of ["D1856", "CRM Online", "1856", "Elena Rusu", "068111222", "NP adresa"]) expect(html, text).toContain(text);
  });

  test("importul real: o comandă din foaia fictivă primește ID S și apare în listă și în fișă, cu rândul din foaie", async () => {
    // Foaia fictivă începe goală (rândul scris de formularul din `beforeEach` se scoate): primul rând de date e rândul 2.
    fake.sheet(SKIN_ID).rows.length = 0;
    fake.sheet(SKIN_ID).rows.push(crmDataRow("S9201", "Importat Real"), crmDataRow("S9202", "Alt Importat"));
    await runCrmImport(["--crm", "all", "--source", "sheets"], {
      pool,
      sheets: fake.api,
      spreadsheetIds: { skin: SKIN_ID, online: ONLINE_ID },
      now: () => NOW,
    });

    const found = await page("Manager", "/crm/comenzi?q=S9202");
    expect(rowCount(found.body)).toBe(1);
    expect(found.body).toContain("Alt Importat");
    expect(found.body).toContain("<td>S9202</td>");
    const id = /href="\/crm\/comenzi\/([0-9a-f-]{36})"/.exec(found.body)![1]!;

    const detail = (await page("Manager", `/crm/comenzi/${id}`)).body;
    for (const text of ["S9202", "Alt Importat", "CRM Skin", "Rândul", "3", "Crema 24K Golden", "320.00 MDL", "1. Precomanda"]) {
      expect(detail, text).toContain(text);
    }
    // Primul rând de date din foaie e rândul 2, al doilea rândul 3.
    const first = await page("Manager", "/crm/comenzi?q=S9201");
    const firstId = /href="\/crm\/comenzi\/([0-9a-f-]{36})"/.exec(first.body)![1]!;
    expect((await page("Manager", `/crm/comenzi/${firstId}`)).body).toMatch(/<dt>Rândul<\/dt><dd>2<\/dd>/);
    expect(detail).toMatch(/<dt>Rândul<\/dt><dd>3<\/dd>/);
  });
});

describe("GET /crm/comenzi/:id: comanda din formular", () => {
  test("fișa arată liniile, totalul, istoricul de statusuri, autorul cu numele contului și rândul scris în foaie", async () => {
    const html = (await page("Manager", `/crm/comenzi/${data.skinForm}`)).body;
    for (const text of [
      data.skinForm,
      "Formular CRM (crm_form)",
      "Operator: Manager",
      "Sună după ora 18",
      "Gheorghe Test",
      "Str. Formular 5, Chișinău",
      "SD40985",
      "Crema Avocado",
      "470.00 MDL",
      "1. Precomanda",
      "(creată) → pre_order",
      "pre_order → on_hold",
      "CRM Skin",
      "written",
      "NP adresa",
    ]) {
      expect(html, text).toContain(text);
    }
    // ID CRM încă nu există: nu a trecut prin foaie și import.
    expect(html).toMatch(/<dt>ID CRM \(S\/D\)<\/dt><dd>—<\/dd>/);
    // Rândul scris în foaie: numărul lui.
    expect(html).toMatch(/<dt>Rândul<\/dt><dd>2<\/dd>/);
    // Fără ID CRM sau fără conversație, comanda nu are legături; nu apare „nu se aplică” (nu vine din foaie).
    expect(html).not.toContain("nu se aplică");
  });

  test("numărul liniilor și ordinea lor se păstrează; suma pe linie e oferta exactă, nu cantitate × preț rotunjit", async () => {
    const id = await seedOrder({
      name: "Client Trei Bucăți",
      phone: "061555777",
      page: "Skin Look",
      channel: "F",
      occurredAt: "2026-11-15T12:00:00+02:00",
      lines: [{ sku: "SD40985", name: "Crema Avocado", quantity: 3, price: 196.67 }],
    });
    await pool.query(`UPDATE order_lines SET offer_total = 590 WHERE order_id = $1`, [id]);
    const html = (await page("Manager", `/crm/comenzi/${id}`)).body;
    expect(html).toContain("196.67");
    expect(html).toContain("<td>590.00</td>");
    expect(html).toContain("590.00 MDL");
  });
});

describe("GET /crm/comenzi/:id: conversația și datele personale", () => {
  async function seedMessages(count = 2, evil = false): Promise<void> {
    for (let index = 1; index <= count; index += 1) {
      const text = evil && index === 1 ? '<script>alert("conv")</script>\nal doilea rând' : `Mesaj numărul ${String(index).padStart(2, "0")}`;
      await pool.query(
        `INSERT INTO messages (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
         VALUES ($1, $2, 'meta', 'messenger', $3, $4, '2026-11-14T09:00:00+02:00'::timestamptz + make_interval(mins => $5::int))`,
        [data.conversationId, index % 2 === 1 ? "inbound" : "outbound", `mid-${index}`, text, index],
      );
    }
  }

  test("rolurile cu `order.view_phone` (pe pagina comenzii) văd telefonul și conversația; textul cu <script> e scăpat", async () => {
    await seedMessages(2, true);
    for (const username of WITH_PHONE.filter((name) => name !== "diana")) {
      const html = (await page(username, `/crm/comenzi/${data.skinAi}`)).body;
      expect(html, username).toContain("+373 69 555 666");
      expect(html, username).toMatch(/<h2[^>]*>Conversația<\/h2>/);
      expect(html, username).toContain("&lt;script&gt;alert(&quot;conv&quot;)&lt;/script&gt;");
      expect(html, username).not.toContain("<script>alert");
      expect(html, username).toContain("Mesaj numărul 02");
      expect(html, username).toContain("Primit");
      expect(html, username).toContain("Trimis");
    }
  });

  test("operatorul Online nu vede conversația unei comenzi Skin (nici fișa: 403)", async () => {
    await seedMessages(2);
    const response = await page("diana", `/crm/comenzi/${data.skinAi}`);
    expect(response.status).toBe(403);
    expect(response.body).not.toContain("Mesaj numărul");
  });

  test("conținutul și contabilitatea nu primesc nici telefonul, nici conversația, nici un indiciu al lor în HTML", async () => {
    await seedMessages(3, true);
    for (const username of WITHOUT_PHONE) {
      const response = await page(username, `/crm/comenzi/${data.skinAi}`);
      expect(response.status, username).toBe(200);
      for (const text of ["555 666", "Mesaj numărul", "alert(", "Conversația", "Telefon"]) {
        expect(response.body, `${username} ${text}`).not.toContain(text);
      }
      // Numele și adresa rămân.
      expect(response.body, username).toContain(NAMES.skinAi);
      expect(response.body, username).toContain("Str. Test 1, Chișinău");
    }
  });

  test("se citesc doar ultimele 30 de mesaje, în ordine cronologică", async () => {
    await seedMessages(35);
    const html = (await page("owner-db", `/crm/comenzi/${data.skinAi}`)).body;
    expect(html).toContain("Mesaj numărul 35");
    expect(html).toContain("Mesaj numărul 06");
    expect(html).not.toContain("Mesaj numărul 05");
    expect(html).not.toContain("Mesaj numărul 01");
    expect(html.indexOf("Mesaj numărul 06")).toBeLessThan(html.indexOf("Mesaj numărul 35"));
    expect(html.match(/class="crm-message /g)).toHaveLength(30);
  });

  test("un mesaj fără text (atașament) se arată ca „(fără text)”; conversația goală, ca „Fără date încă”", async () => {
    await pool.query(
      `INSERT INTO messages (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
       VALUES ($1, 'inbound', 'meta', 'messenger', 'mid-null', NULL, '2026-11-14T09:00:00+02:00')`,
      [data.conversationId],
    );
    const html = (await page("owner-db", `/crm/comenzi/${data.skinAi}`)).body;
    expect(html).toContain("(fără text)");
    // O comandă fără conversație.
    const none = (await page("owner-db", `/crm/comenzi/${data.skinImported}`)).body;
    expect(none).toMatch(/<h2[^>]*>Conversația<\/h2>\s*<p class="crm-hint">Fără date încă<\/p>/);
  });

  test("comanda AI: originea, autorul și lipsa ID-ului CRM", async () => {
    const html = (await page("owner-db", `/crm/comenzi/${data.skinAi}`)).body;
    for (const text of ["Vânzător AI (F)", "Vânzătorul AI: ai-order-approval", "pending_approval", "meta"]) expect(html, text).toContain(text);
    expect(html).toMatch(/<dt>ID CRM \(S\/D\)<\/dt><dd>—<\/dd>/);
  });
});

describe("GET /crm/comenzi/:id: apeluri, livrare, plată", () => {
  async function seedCallsDeliveryPayment(): Promise<void> {
    // Comanda AI are conversație și contact: poate avea sarcini legate de ea.
    const other = await seedOrder({
      name: NAMES.skinAi,
      phone: "+373 69 555 666",
      page: "Skin Look",
      channel: "meta",
      occurredAt: "2026-11-01T09:00:00+02:00",
      contactId: data.contactId,
      conversationId: data.conversationId,
      createdByType: "ai",
      createdById: "ai-order-approval",
      source: "F",
      sourceOrderId: "meta:ai-other",
    });
    const task = async (fields: { orderId: string | null; conversationId: string | null; status: string; nextStep: string | null; result: string | null; due: string }) =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO customer_tasks (contact_id, conversation_id, order_id, task_type, status, due_at, next_step, result, creator_type, creator_id, completed_at)
           VALUES ($1, $2, $3, 'call', $4, $5::timestamptz, $6, $7, 'operator', 'Operator', CASE WHEN $4 = 'completed' THEN $5::timestamptz END)
           RETURNING id`,
          [data.contactId, fields.conversationId, fields.orderId, fields.status, fields.due, fields.nextStep, fields.result],
        )
      ).rows[0]!.id;
    const linked = await task({ orderId: data.skinAi, conversationId: data.conversationId, status: "completed", nextStep: null, result: "Client confirmat comanda", due: "2026-11-15T10:00:00+02:00" });
    await task({ orderId: null, conversationId: null, status: "open", nextStep: "Sună din nou luni dimineața", result: null, due: "2026-11-17T09:00:00+02:00" });
    await task({ orderId: other, conversationId: data.conversationId, status: "open", nextStep: "Task doar pe cealaltă comandă", result: null, due: "2026-11-02T09:00:00+02:00" });
    await pool.query(
      `INSERT INTO call_attempts (task_id, attempt_number, started_at, ended_at, result, next_step)
       VALUES ($1, 1, '2026-11-15T10:05:00+02:00', '2026-11-15T10:07:00+02:00', 'Nu a răspuns', 'Reîncercăm după-amiază'),
              ($1, 2, '2026-11-15T15:00:00+02:00', '2026-11-15T15:03:00+02:00', 'A răspuns și a confirmat', NULL)`,
      [linked],
    );

    const delivery = await pool.query<{ id: string }>(
      `INSERT INTO deliveries (order_id, courier, external_code, status, handed_over_at, last_event_at)
       VALUES ($1, 'qcn', 'AWB-TEST-1', 'handed_to_courier', '2026-11-12T08:00:00+02:00', '2026-11-12T08:00:00+02:00') RETURNING id`,
      [data.skinImported],
    );
    await pool.query(
      `INSERT INTO delivery_events (delivery_id, event_type, occurred_at, source_type)
       VALUES ($1, 'handed_over', '2026-11-12T08:00:00+02:00', 'system')`,
      [delivery.rows[0]!.id],
    );
    const payment = await pool.query<{ id: string }>(
      `INSERT INTO payments (provider, external_payment_id, source_document, external_delivery_code, received_at, gross_amount, commission_amount, idempotency_key, status)
       VALUES ('qcn', 'PAY-TEST-1', 'DOC-TEST-1', 'AWB-TEST-1', '2026-11-14T11:00:00+02:00', 759, 9, 'idem-test-1', 'matched') RETURNING id`,
    );
    await pool.query(
      `INSERT INTO payment_matches (payment_id, order_id, delivery_id, status, difference_amount, match_method, actor_type, matched_at)
       VALUES ($1, $2, $3, 'matched', 0, 'external_code_and_amount', 'system', '2026-11-14T11:05:00+02:00')`,
      [payment.rows[0]!.id, data.skinImported, delivery.rows[0]!.id],
    );
  }

  test("apelurile: cele ale comenzii și cele ale contactului fără comandă, cu încercările; nu cele ale altei comenzi", async () => {
    await seedCallsDeliveryPayment();
    const html = (await page("owner-db", `/crm/comenzi/${data.skinAi}`)).body;
    for (const text of ["Client confirmat comanda", "Nu a răspuns", "Reîncercăm după-amiază", "A răspuns și a confirmat", "Sună din nou luni dimineața", "Încercarea 1", "Încercarea 2"]) {
      expect(html, text).toContain(text);
    }
    expect(html).not.toContain("Task doar pe cealaltă comandă");
    // Conturile cu `order.view` văd apelurile (nu conțin telefonul), și conținutul.
    expect((await page("doina", `/crm/comenzi/${data.skinAi}`)).body).toContain("Client confirmat comanda");
  });

  test("livrarea: curierul, AWB, statusul și evenimentele", async () => {
    await seedCallsDeliveryPayment();
    for (const username of ["owner-db", "victor", "doina", "contabil", "Manager"]) {
      const html = (await page(username, `/crm/comenzi/${data.skinImported}`)).body;
      for (const text of ["AWB-TEST-1", "handed_to_courier", "handed_over", "QCN"]) expect(html, `${username} ${text}`).toContain(text);
    }
  });

  test("plata se vede numai cu `payment.view`: ownerul și contabilitatea; restul nu primesc nici secțiunea, nici datele ei", async () => {
    await seedCallsDeliveryPayment();
    for (const username of ["owner-db", ENV_OWNER.username, "contabil"]) {
      const html = (await page(username, `/crm/comenzi/${data.skinImported}`)).body;
      expect(html, username).toMatch(/<h2[^>]*>Plata<\/h2>/);
      for (const text of ["PAY-TEST-1", "DOC-TEST-1", "759.00", "9.00", "750.00", "external_code_and_amount"]) expect(html, `${username} ${text}`).toContain(text);
    }
    for (const username of ["Manager", "Operator", "victor", "doina"]) {
      const response = await page(username, `/crm/comenzi/${data.skinImported}`);
      expect(response.status, username).toBe(200);
      for (const text of ["Plata", "PAY-TEST-1", "DOC-TEST-1", "750.00"]) expect(response.body, `${username} ${text}`).not.toContain(text);
    }
  });

  test("o comandă fără apeluri, livrare sau plată arată „Fără date încă” la fiecare secțiune goală", async () => {
    const owner = (await page("owner-db", `/crm/comenzi/${data.onlineOrder}`)).body;
    // Conversația, apelurile, plata și rândul din foaie (nu are rând legat, iar scrierea nu se aplică). Livrarea are curierul din comandă.
    expect(owner.split("Fără date încă").length - 1).toBe(4);
    expect(owner).toMatch(/<dt>Curier în comandă<\/dt><dd>Posta<\/dd>/);
  });
});

describe("serviciul de interogări, fără randare: datele nu ies fără drept", () => {
  const principal = (username: string): CrmOrderUser => {
    const account = TEST_ACCOUNTS.find((candidate) => candidate.username === username)!;
    return { id: randomUUID(), username, role: account.role, page: account.page, active: true };
  };

  async function seedSensitive(): Promise<void> {
    await pool.query(
      `INSERT INTO messages (conversation_id, direction, provider, channel, provider_message_id, body, occurred_at)
       VALUES ($1, 'inbound', 'meta', 'messenger', 'svc-1', 'Mesaj cu date personale', '2026-11-14T09:00:00+02:00')`,
      [data.conversationId],
    );
    const delivery = await pool.query<{ id: string }>(
      `INSERT INTO deliveries (order_id, courier, external_code, status, handed_over_at, last_event_at)
       VALUES ($1, 'qcn', 'AWB-SVC-1', 'handed_to_courier', '2026-11-12T08:00:00+02:00', '2026-11-12T08:00:00+02:00') RETURNING id`,
      [data.skinAi],
    );
    const payment = await pool.query<{ id: string }>(
      `INSERT INTO payments (provider, external_payment_id, source_document, received_at, gross_amount, commission_amount, idempotency_key, status)
       VALUES ('qcn', 'PAY-SVC-1', 'DOC-SVC-1', '2026-11-14T11:00:00+02:00', 270, 0, 'idem-svc-1', 'matched') RETURNING id`,
    );
    await pool.query(
      `INSERT INTO payment_matches (payment_id, order_id, delivery_id, status, difference_amount, match_method, actor_type, matched_at)
       VALUES ($1, $2, $3, 'matched', 0, 'external_code_and_amount', 'system', '2026-11-14T11:05:00+02:00')`,
      [payment.rows[0]!.id, data.skinAi, delivery.rows[0]!.id],
    );
  }

  test("lista: telefonul iese din serviciu numai la conturile cu `order.view_phone`, indiferent de randare", async () => {
    for (const username of ALL_ROLES) {
      const user = username === ENV_OWNER.username ? ({ role: "owner", page: null, active: true } satisfies CrmPermissionUser) : principal(username);
      const outcome = await listOrders(pool, user, {});
      expect(outcome.kind, username).toBe("ok");
      if (outcome.kind !== "ok") continue;
      const phones = outcome.list.rows.map((row) => row.phone);
      if (WITHOUT_PHONE.includes(username)) {
        expect(phones.every((phone) => phone === null), username).toBe(true);
        expect(outcome.list.showPhone, username).toBe(false);
      } else {
        expect(phones.some((phone) => phone !== null), username).toBe(true);
        expect(outcome.list.showPhone, username).toBe(true);
      }
    }
  });

  test("lista: un cont fără `order.view` (inactiv sau cu rol necunoscut) e refuzat", async () => {
    for (const user of [
      { role: "owner", page: null, active: false },
      { role: "necunoscut", page: null, active: true },
      { role: "operator", page: null, active: true },
    ] satisfies CrmPermissionUser[]) {
      expect(await listOrders(pool, user, {}), JSON.stringify(user)).toEqual({ kind: "forbidden" });
    }
  });

  test("lista: scopul de pagină se impune și când filtrul cere cealaltă pagină", async () => {
    const outcome = await listOrders(pool, principal("Manager"), { pagina: "Online" });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.list.rows).toEqual([]);
      expect(outcome.list.pages).toEqual(["Skin Look"]);
    }
    const all = await listOrders(pool, principal("Manager"), {});
    if (all.kind === "ok") expect(all.list.rows.every((row) => row.page === "Skin Look")).toBe(true);
  });

  test("fișa: telefonul, conversația și plata ies numai cu dreptul fiecăreia", async () => {
    await seedSensitive();
    const detail = async (username: string) => {
      const user = username === ENV_OWNER.username ? ({ role: "owner", page: null, active: true } satisfies CrmPermissionUser) : principal(username);
      const outcome = await getOrderDetail(pool, user, data.skinAi);
      if (outcome.kind !== "ok") throw new Error(username + ": " + outcome.kind);
      return outcome.order;
    };
    for (const username of ["owner-db", ENV_OWNER.username]) {
      const order = await detail(username);
      expect(order.customer.phone, username).toBe("+373 69 555 666");
      expect(order.conversation?.map((message) => message.text), username).toEqual(["Mesaj cu date personale"]);
      expect(order.payments?.map((payment) => payment.externalPaymentId), username).toEqual(["PAY-SVC-1"]);
    }
    for (const username of ["Manager", "Operator", "victor"]) {
      const order = await detail(username);
      expect(order.customer.phone, username).toBe("+373 69 555 666");
      expect(order.conversation, username).toHaveLength(1);
      expect(order.payments, username).toBeNull();
    }
    for (const username of WITHOUT_PHONE) {
      const order = await detail(username);
      expect(order.customer.phone, username).toBeNull();
      expect(order.conversation, username).toBeNull();
      expect(order.payments === null, username).toBe(username !== "contabil");
      expect(order.customer.name, username).toBe(NAMES.skinAi);
    }
    expect((await detail("contabil")).payments?.map((payment) => payment.externalPaymentId)).toEqual(["PAY-SVC-1"]);
  });

  test("fișa: pagina străină, comanda fără pagină și ID-urile greșite", async () => {
    expect(await getOrderDetail(pool, principal("diana"), data.skinAi)).toEqual({ kind: "forbidden" });
    expect(await getOrderDetail(pool, principal("Manager"), data.onlineImported)).toEqual({ kind: "forbidden" });
    expect(await getOrderDetail(pool, principal("victor"), data.noPage)).toEqual({ kind: "forbidden" });
    expect((await getOrderDetail(pool, principal("owner-db"), data.noPage)).kind).toBe("ok");
    expect(await getOrderDetail(pool, principal("owner-db"), MISSING_ID)).toEqual({ kind: "not_found" });
    expect(await getOrderDetail(pool, principal("owner-db"), "x'; DROP TABLE orders; --")).toEqual({ kind: "not_found" });
    expect(await getOrderDetail(pool, { role: "owner", page: null, active: false }, data.skinAi)).toEqual({ kind: "forbidden" });
  });
});
