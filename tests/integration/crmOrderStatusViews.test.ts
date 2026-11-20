import { randomUUID } from "node:crypto";

import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { createCrmOrderApi } from "../../src/crm/crmOrderApi.js";
import { getOrderDetail, listOrders } from "../../src/crm/crmOrderQueries.js";
import { createCrmSheetWriter, type CrmSheetWriter } from "../../src/crm/crmSheetWriter.js";
import { createStatusSheetClient, syncStatusWrites } from "../../src/crm/crmStatusSheetSync.js";
import type { CrmPermissionUser } from "../../src/crm/permissions.js";
import { createUserAuthenticator } from "../../src/dashboard/auth.js";
import { createCrmUserRepository } from "../../src/db/crmUserRepository.js";
import { buildApp } from "../../src/http/app.js";
import { ONLINE_HEADERS_READY, SKIN_HEADERS, createFakeSheets } from "../helpers/fakeCrmSheets.js";
import { ENV_OWNER, createTestDatabase, hashEnvOwnerPassword, insertAccounts, type TestDatabase } from "../helpers/crmTestDb.js";
import { httpHelpers, seedStatusOrder, sheetRow } from "../helpers/crmStatusFixtures.js";

const SKIN_ID = "skin-sheet";
const ONLINE_ID = "online-sheet";

let database: TestDatabase;
let pool: Pool;
let app: FastifyInstance;
let fake: ReturnType<typeof createFakeSheets>;
let http: ReturnType<typeof httpHelpers>;

const account = (role: CrmPermissionUser["role"], page: CrmPermissionUser["page"] = null): CrmPermissionUser => ({ role, page, active: true });
const OWNER_ACCOUNT = account("owner");
const OPERATOR_SKIN_ACCOUNT = account("operator", "Skin Look");
const OPERATOR_ONLINE_ACCOUNT = account("operator", "Online");

beforeAll(async () => {
  database = await createTestDatabase("status_views");
  pool = database.pool;
  await insertAccounts(pool);
  fake = createFakeSheets([
    { spreadsheetId: SKIN_ID, headers: SKIN_HEADERS, rows: [] },
    { spreadsheetId: ONLINE_ID, headers: ONLINE_HEADERS_READY, rows: [] },
  ]);
  const writer: CrmSheetWriter = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api });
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
  await pool.query("TRUNCATE TABLE payment_matches, payments, delivery_events, deliveries CASCADE");
  fake.sheet(SKIN_ID).rows.length = 0;
  fake.sheet(ONLINE_ID).rows.length = 0;
  fake.calls.length = 0;
  fake.writes.length = 0;
});

/** O livrare și o plată potrivită (`matched`) pentru comandă, ca la încasarea de la curier. */
async function seedMatchedPayment(orderId: string, key: string): Promise<void> {
  const delivery = await pool.query<{ id: string }>(
    `INSERT INTO deliveries (order_id, courier, external_code, status, handed_over_at, last_event_at)
     VALUES ($1, 'qcn', $2, 'handed_to_courier', '2026-11-12T08:00:00+02:00', '2026-11-12T08:00:00+02:00') RETURNING id`,
    [orderId, `AWB-${key}`],
  );
  await pool.query(
    `INSERT INTO delivery_events (delivery_id, event_type, occurred_at, source_type) VALUES ($1, 'handed_over', '2026-11-12T08:00:00+02:00', 'system')`,
    [delivery.rows[0]!.id],
  );
  const payment = await pool.query<{ id: string }>(
    `INSERT INTO payments (provider, external_payment_id, source_document, external_delivery_code, received_at, gross_amount, commission_amount, idempotency_key, status)
     VALUES ('qcn', $1, $2, $3, '2026-11-14T11:00:00+02:00', 270, 9, $4, 'matched') RETURNING id`,
    [`PAY-${key}`, `DOC-${key}`, `AWB-${key}`, `idem-${key}`],
  );
  await pool.query(
    `INSERT INTO payment_matches (payment_id, order_id, delivery_id, status, difference_amount, match_method, actor_type, matched_at)
     VALUES ($1, $2, $3, 'matched', 0, 'external_code_and_amount', 'system', '2026-11-14T11:05:00+02:00')`,
    [payment.rows[0]!.id, orderId, delivery.rows[0]!.id],
  );
}

async function detailOf(user: CrmPermissionUser, id: string) {
  const outcome = await getOrderDetail(pool, user, id);
  if (outcome.kind !== "ok") throw new Error(`detail_${outcome.kind}`);
  return outcome.order;
}

describe("fișa comenzii (serviciul): statusuri, acțiuni, sincronizare", () => {
  test("statusurile derivate vin din `orders.status`, iar plata numai cu `payment.view`", async () => {
    const handed = await seedStatusOrder(pool, { status: "handed_to_courier_legacy", legacyStatus: "3. Livrat" });
    const paid = await seedStatusOrder(pool, { status: "handed_to_courier_legacy", legacyStatus: "3. Livrat" });
    await seedMatchedPayment(paid.id, "1");
    const cancelled = await seedStatusOrder(pool, { status: "cancelled", legacyStatus: "4. Anulat" });

    expect((await detailOf(OWNER_ACCOUNT, handed.id)).statuses).toEqual({ order: "Confirmată", delivery: "Predată curierului", payment: "Fără încasare asociată" });
    expect((await detailOf(OWNER_ACCOUNT, paid.id)).statuses).toEqual({ order: "Confirmată", delivery: "Predată curierului", payment: "Încasată" });
    expect((await detailOf(OWNER_ACCOUNT, cancelled.id)).statuses).toEqual({ order: "Anulată", delivery: "Nepredată", payment: "Nu se încasează" });
    expect((await detailOf(account("accounting"), paid.id)).statuses.payment).toBe("Încasată");
    for (const role of ["logistics", "content", "caller"] as const) {
      expect((await detailOf(account(role), paid.id)).statuses, role).toEqual({ order: "Confirmată", delivery: "Predată curierului", payment: null });
    }
    expect((await detailOf(OPERATOR_SKIN_ACCOUNT, paid.id)).statuses.payment).toBeNull();
  });

  test("acțiunile oferite: tranziția permisă ∩ drepturile contului pe pagina comenzii", async () => {
    const open = await seedStatusOrder(pool);
    const handed = await seedStatusOrder(pool, { status: "handed_to_courier_legacy", legacyStatus: "3. Livrat" });
    const names = async (user: CrmPermissionUser, id: string) => (await detailOf(user, id)).statusActions.map((candidate) => candidate.action);

    expect(await names(OWNER_ACCOUNT, open.id)).toEqual(["on_hold", "call_again", "no_answer", "cancel", "handover"]);
    expect(await names(OPERATOR_SKIN_ACCOUNT, open.id)).toEqual(["on_hold", "call_again", "no_answer", "cancel"]);
    // Operatorul celeilalte pagini nici nu vede fișa, deci nu primește nicio acțiune.
    expect((await getOrderDetail(pool, OPERATOR_ONLINE_ACCOUNT, open.id)).kind).toBe("forbidden");
    expect(await names(account("caller"), open.id)).toEqual(["on_hold", "call_again", "no_answer", "cancel"]);
    expect(await names(account("logistics"), open.id)).toEqual(["handover"]);
    expect(await names(account("content"), open.id)).toEqual([]);
    expect(await names(account("accounting"), open.id)).toEqual([]);
    expect(await names(OWNER_ACCOUNT, handed.id)).toEqual(["returned_physically", "exchange_returned"]);
    expect(await names(account("logistics"), handed.id)).toEqual(["returned_physically", "exchange_returned"]);
    expect(await names(OPERATOR_SKIN_ACCOUNT, handed.id)).toEqual([]);

    const detail = await detailOf(OWNER_ACCOUNT, handed.id);
    expect(detail.statusActions).toEqual([
      { action: "returned_physically", label: "Returnată fizic (refuz)", confirm: true },
      { action: "exchange_returned", label: "Schimb returnat", confirm: true },
    ]);
  });

  test("stările finale, comenzile fără status din foaie și cele fără pagină", async () => {
    const final = await seedStatusOrder(pool, { status: "cancelled", legacyStatus: "4. Anulat" });
    const aiOrder = await seedStatusOrder(pool, { status: "approved", legacyStatus: null, crmId: null, source: "F", sourceOrderId: "meta:ai-1" });
    const noPage = await seedStatusOrder(pool, { page: null, crmId: null, source: "F", sourceOrderId: "meta:fara-pagina", legacyStatus: null });
    expect((await detailOf(OWNER_ACCOUNT, final.id)).statusActions).toEqual([]);
    expect((await detailOf(OWNER_ACCOUNT, aiOrder.id)).statusActions).toEqual([]);
    expect((await detailOf(OWNER_ACCOUNT, noPage.id)).statusActions.map((candidate) => candidate.action)).toEqual([
      "on_hold",
      "call_again",
      "no_answer",
      "cancel",
      "handover",
    ]);
    expect((await detailOf(OWNER_ACCOUNT, noPage.id)).statusSync).toBeNull();
  });

  test("starea sincronizării urmează rândul din coadă: pending, written, conflict (cu valoarea din foaie), needs_operator", async () => {
    const { id } = await seedStatusOrder(pool);
    expect((await detailOf(OWNER_ACCOUNT, id)).statusSync).toBeNull();
    const api = createCrmOrderApi({ pool, writer: createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api }) });
    const owner = { id: "env-owner", username: "Owner-env", role: "owner" as const, page: null, active: true };
    await api.changeStatus(owner, id, { action: "on_hold", idempotencyKey: randomUUID() });

    expect((await detailOf(OWNER_ACCOUNT, id)).statusSync).toMatchObject({
      state: "pending",
      fromStatus: "1. Precomanda",
      toStatus: "16. In asteptare",
      sheetStatus: null,
      attempts: 0,
    });
    expect((await detailOf(OWNER_ACCOUNT, id)).statusSync?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'written'`);
    expect((await detailOf(OWNER_ACCOUNT, id)).statusSync?.state).toBe("written");

    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'conflict', last_error = 'sheet_status_conflict:3. Livrat'`);
    const conflicted = await detailOf(OWNER_ACCOUNT, id);
    expect(conflicted.statusSync).toMatchObject({ state: "conflict", sheetStatus: "3. Livrat", toStatus: "16. In asteptare" });
    // Cât timp e conflict, nu se mai oferă schimbări de status.
    expect(conflicted.statusActions).toEqual([]);

    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'needs_operator', last_error = 'sheet_rows_not_found', attempts = 5`);
    const needs = await detailOf(OWNER_ACCOUNT, id);
    expect(needs.statusSync).toMatchObject({ state: "needs_operator", sheetStatus: null, attempts: 5 });
    expect(needs.statusActions.length).toBeGreaterThan(0);
  });

  test("după mai multe schimbări se arată ultima", async () => {
    const { id } = await seedStatusOrder(pool);
    const api = createCrmOrderApi({ pool, writer: createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api }) });
    const owner = { id: "env-owner", username: "Owner-env", role: "owner" as const, page: null, active: true };
    await api.changeStatus(owner, id, { action: "on_hold", idempotencyKey: randomUUID() });
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'written'`);
    await api.changeStatus(owner, id, { action: "no_answer", idempotencyKey: randomUUID() });
    expect((await detailOf(OWNER_ACCOUNT, id)).statusSync).toMatchObject({ state: "pending", fromStatus: "16. In asteptare", toStatus: "15. Nu a raspuns" });
  });
});

describe("lista comenzilor (serviciul): coloanele de status", () => {
  test("fiecare rând are cele trei statusuri; plata numai cu `payment.view` pe toate paginile din listă", async () => {
    const open = await seedStatusOrder(pool, { page: "Skin Look" });
    const paid = await seedStatusOrder(pool, { page: "Online", status: "handed_to_courier_legacy", legacyStatus: "3. Livrat" });
    await seedMatchedPayment(paid.id, "L1");
    const refused = await seedStatusOrder(pool, { status: "refused_legacy", legacyStatus: "5. Refuz" });

    const owner = await listOrders(pool, OWNER_ACCOUNT, {});
    if (owner.kind !== "ok") throw new Error("forbidden");
    expect(owner.list.showPayment).toBe(true);
    const byId = new Map(owner.list.rows.map((row) => [row.id, row.statuses]));
    expect(byId.get(open.id)).toEqual({ order: "Precomandă", delivery: "Nepredată", payment: "—" });
    expect(byId.get(paid.id)).toEqual({ order: "Confirmată", delivery: "Predată curierului", payment: "Încasată" });
    expect(byId.get(refused.id)).toEqual({ order: "Confirmată", delivery: "Returnată fizic", payment: "Nu se încasează" });

    for (const user of [account("accounting")]) {
      const result = await listOrders(pool, user, {});
      if (result.kind !== "ok") throw new Error("forbidden");
      expect(result.list.showPayment).toBe(true);
    }
    for (const user of [account("logistics"), account("content"), account("caller"), OPERATOR_SKIN_ACCOUNT, OPERATOR_ONLINE_ACCOUNT]) {
      const result = await listOrders(pool, user, {});
      if (result.kind !== "ok") throw new Error("forbidden");
      expect(result.list.showPayment, user.role).toBe(false);
      expect(result.list.rows.every((row) => row.statuses.payment === null), user.role).toBe(true);
      expect(result.list.rows.every((row) => row.statuses.order !== "—" && row.statuses.delivery !== "—"), user.role).toBe(true);
    }
  });

  test("plata nu se citește din baza de date fără drept: interogarea fără `payment.view` nu atinge `payment_matches`", async () => {
    const spy = vi.spyOn(pool, "query");
    try {
      await seedStatusOrder(pool);
      spy.mockClear();
      await listOrders(pool, account("content"), {});
      const sql = spy.mock.calls.map((call) => String(typeof call[0] === "string" ? call[0] : (call[0] as { text?: string }).text ?? "")).join("\n");
      expect(sql).not.toContain("payment_matches");
      spy.mockClear();
      await listOrders(pool, OWNER_ACCOUNT, {});
      const ownerSql = spy.mock.calls.map((call) => String(typeof call[0] === "string" ? call[0] : (call[0] as { text?: string }).text ?? "")).join("\n");
      expect(ownerSql).toContain("payment_matches");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("paginile HTML", () => {
  const statusUrl = (id: string) => `/crm/api/comenzi/${id}/status`;

  test("fișa: fiecare cont primește butoanele lui; confirmarea cere numai anularea și predarea", async () => {
    const { id } = await seedStatusOrder(pool);
    const buttons = (html: string) => [...html.matchAll(/data-action="([a-z_]+)" data-label="[^"]*" data-confirm="([01])"/g)].map((match) => `${match[1]}:${match[2]}`);

    const operator = await http.get(`/crm/comenzi/${id}`, await http.sessionOf("Manager"));
    expect(operator.statusCode).toBe(200);
    expect(buttons(operator.body)).toEqual(["on_hold:0", "call_again:0", "no_answer:0", "cancel:1"]);
    expect(operator.body).toContain("<dt>Comanda</dt><dd>Precomandă</dd>");
    expect(operator.body).toContain("<dt>Livrarea</dt><dd>Nepredată</dd>");
    expect(operator.body).not.toContain("<dt>Plata</dt>");
    expect(operator.body.match(/<script>/g)).toHaveLength(1);

    const owner = await http.get(`/crm/comenzi/${id}`, await http.sessionOf("owner-db"));
    expect(buttons(owner.body)).toEqual(["on_hold:0", "call_again:0", "no_answer:0", "cancel:1", "handover:1"]);
    expect(owner.body).toContain("<dt>Plata</dt><dd>—</dd>");

    const content = await http.get(`/crm/comenzi/${id}`, await http.sessionOf("doina"));
    expect(content.statusCode).toBe(200);
    expect(buttons(content.body)).toEqual([]);
    expect(content.body).not.toContain("<script>");
    expect(content.body).toContain("<dt>Comanda</dt><dd>Precomandă</dd>");

    const logistics = await http.get(`/crm/comenzi/${id}`, await http.sessionOf("victor"));
    expect(buttons(logistics.body)).toEqual(["handover:1"]);
  });

  test("circuitul întreg prin HTTP: buton → POST → fișa arată „Se scrie în foaie” → bucla scrie → „Scris în foaie”", async () => {
    fake.sheet(SKIN_ID).rows.push(sheetRow("S9301"));
    const { id } = await seedStatusOrder(pool, { crmId: "S9301", rows: [2] });
    const session = await http.sessionOf("Manager");

    const changed = await http.post(statusUrl(id), session, { action: "no_answer", idempotencyKey: randomUUID() });
    expect(changed.statusCode).toBe(200);

    let page = (await http.get(`/crm/comenzi/${id}`, session)).body;
    expect(page).toContain("<dt>Comanda</dt><dd>Nu a răspuns</dd>");
    expect(page).toContain("<dt>Sincronizare cu foaia</dt><dd>Se scrie în foaie</dd>");
    expect(page).toContain("15. Nu a raspuns");
    expect(page).toContain("pre_order → no_answer");

    const sync = await syncStatusWrites(pool, createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api }));
    expect(sync.written).toBe(1);

    page = (await http.get(`/crm/comenzi/${id}`, session)).body;
    expect(page).toContain("<dt>Sincronizare cu foaia</dt><dd>Scris în foaie</dd>");
  });

  test("conflictul apare în fișă cu ambele valori, iar butoanele dispar", async () => {
    fake.sheet(SKIN_ID).rows.push(sheetRow("S9302"));
    const { id } = await seedStatusOrder(pool, { crmId: "S9302", rows: [2] });
    const session = await http.sessionOf("owner-db");
    await http.post(statusUrl(id), session, { action: "no_answer", idempotencyKey: randomUUID() });
    fake.sheet(SKIN_ID).rows[0]![11] = "3. Livrat";
    await syncStatusWrites(pool, createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api }));

    const page = (await http.get(`/crm/comenzi/${id}`, session)).body;

    expect(page).toContain("Conflict cu foaia: Statusul din foaie (3. Livrat) diferă de cel din CRM (15. Nu a raspuns)");
    expect(page).not.toContain('id="status-actions"');
    const refused = await http.post(statusUrl(id), session, { action: "cancel", idempotencyKey: randomUUID() });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ reason: "sync_conflict" });
  });

  test("lista: coloanele de status; plata numai la owner și contabilitate", async () => {
    const paid = await seedStatusOrder(pool, { status: "handed_to_courier_legacy", legacyStatus: "3. Livrat" });
    await seedMatchedPayment(paid.id, "H1");
    await seedStatusOrder(pool);
    await seedStatusOrder(pool, { page: "Online" });

    const owner = (await http.get("/crm/comenzi", await http.sessionOf("owner-db"))).body;
    for (const header of ["Status comandă", "Status livrare", "Status plată"]) expect(owner, header).toMatch(new RegExp(`<th[^>]*>${header}</th>`));
    for (const cell of ["Confirmată", "Predată curierului", "Încasată", "Precomandă", "Nepredată"]) expect(owner, cell).toContain(`<td>${cell}</td>`);

    const accounting = (await http.get("/crm/comenzi", await http.sessionOf("contabil"))).body;
    expect(accounting).toMatch(/<th[^>]*>Status plată<\/th>/);

    for (const username of ["Manager", "diana", "Operator", "victor", "doina"]) {
      const html = (await http.get("/crm/comenzi", await http.sessionOf(username))).body;
      expect(html, username).toMatch(/<th[^>]*>Status comandă<\/th>/);
      expect(html, username).toMatch(/<th[^>]*>Status livrare<\/th>/);
      expect(html, username).not.toMatch(/<th[^>]*>Status plată<\/th>/);
      expect(html, username).not.toContain("Încasată");
    }
  });
});
