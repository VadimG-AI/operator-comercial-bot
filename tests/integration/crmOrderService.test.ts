import { randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { CRM_FORM_AUDIT_ACTIONS, CRM_FORM_EXCEPTION_CODES } from "../../src/crm/crmFormConstants.js";
import {
  attemptFormOrderSheetWrite,
  readSheetState,
  retryFormSheetWrites,
} from "../../src/crm/crmFormSheetSync.js";
import { createCrmSheetWriter, type CrmSheetWriter } from "../../src/crm/crmSheetWriter.js";
import {
  CrmOrderError,
  createCrmOrder,
  type CrmOrderResult,
  type CrmOrderUser,
} from "../../src/crm/orderCreation.js";
import { runDataCoreIntegrity } from "../../src/db/dataCoreIntegrity.js";
import { runCrmImport } from "../../scripts/crm-import.js";
import {
  ONLINE_HEADERS_READY,
  ONLINE_HEADERS_TODAY,
  SKIN_HEADERS,
  createFakeSheets,
  crmDataRow,
  preparedFormulaRows,
  preparedSkinRows,
  type FakeCell,
} from "../helpers/fakeCrmSheets.js";
import { TEST_CATALOG, createTestDatabase, seedCatalog, type TestDatabase } from "../helpers/crmTestDb.js";

const SKIN_ID = "skin-sheet";
const ONLINE_ID = "online-sheet";
const NOW = new Date("2026-11-16T10:00:00.000Z");

const user = (overrides: Partial<CrmOrderUser> = {}): CrmOrderUser => ({
  id: "11111111-1111-4111-8111-111111111111",
  username: "Manager",
  role: "operator",
  page: "Skin Look",
  active: true,
  ...overrides,
});
const OPERATOR_SKIN = user();
const OPERATOR_ONLINE = user({ id: "22222222-2222-4222-8222-222222222222", username: "diana", page: "Online" });
const CALLER = user({ id: "33333333-3333-4333-8333-333333333333", username: "Operator", role: "caller", page: null });
const OWNER = user({ id: "44444444-4444-4444-8444-444444444444", username: "owner-db", role: "owner", page: null });
const ENV_OWNER = user({ id: "env-owner", username: "Owner-env", role: "owner", page: null });

const body = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: randomUUID(),
  phone: "069123456",
  name: "Client Test",
  address: "Str. Test 1, Chișinău",
  courier: "NP adresa",
  source: "F",
  comment: "sună după 18",
  lines: [{ sku: TEST_CATALOG.avocado.sku, quantity: 3 }],
  ...overrides,
});

let database: TestDatabase;
let pool: Pool;
let fake: ReturnType<typeof createFakeSheets>;
let writer: CrmSheetWriter;

function makeFixture(
  onlineHeaders: string[] = ONLINE_HEADERS_READY,
  onlineRows: FakeCell[][] = [],
  skinRows: FakeCell[][] = [],
): void {
  fake = createFakeSheets([
    { spreadsheetId: SKIN_ID, headers: SKIN_HEADERS, rows: skinRows },
    { spreadsheetId: ONLINE_ID, headers: onlineHeaders, rows: onlineRows },
  ]);
  writer = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api });
}

const create = (who: CrmOrderUser, payload: unknown, w: CrmSheetWriter = writer): Promise<CrmOrderResult> =>
  createCrmOrder({ pool, writer: w, now: () => NOW }, who, payload);

async function counts() {
  const result = await pool.query(
    `SELECT (SELECT count(*)::int FROM orders) AS orders,
            (SELECT count(*)::int FROM order_lines) AS lines,
            (SELECT count(*)::int FROM contacts) AS contacts,
            (SELECT count(*)::int FROM audit_log) AS audit,
            (SELECT count(*)::int FROM exceptions) AS exceptions`,
  );
  return result.rows[0] as Record<string, number>;
}

async function orderRow(id: string) {
  return (await pool.query(`SELECT * FROM orders WHERE id = $1`, [id])).rows[0];
}

async function exceptionsOf(orderId: string) {
  const result = await pool.query<{ code: string; status: string; details: string }>(
    `SELECT code, status, details FROM exceptions WHERE order_id = $1 ORDER BY created_at, code`,
    [orderId],
  );
  return result.rows;
}

async function auditOf(orderId: string, action?: string) {
  const result = await pool.query<{ action: string; actor_type: string; actor_id: string | null; details: Record<string, unknown> }>(
    `SELECT action, actor_type, actor_id, details FROM audit_log
     WHERE entity_type = 'order' AND entity_id = $1 AND ($2::text IS NULL OR action = $2)
     ORDER BY created_at, action`,
    [orderId, action ?? null],
  );
  return result.rows;
}

async function expectRefused(promise: Promise<unknown>, kind: "forbidden" | "invalid" | "sheet_not_configured") {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(CrmOrderError);
  expect((error as CrmOrderError).kind).toBe(kind);
  return error as CrmOrderError;
}

beforeAll(async () => {
  database = await createTestDatabase("svc");
  pool = database.pool;
  await seedCatalog(pool);
}, 60_000);

afterAll(async () => {
  await database.drop();
}, 60_000);

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE orders, contacts, audit_log, exceptions CASCADE");
  makeFixture();
});

describe("crearea comenzii: Data Core și foaia", () => {
  test("salvează comanda cu toate câmpurile din plan și o scrie în foaia Skin", async () => {
    const result = await create(
      OPERATOR_SKIN,
      body({
        lines: [
          { sku: TEST_CATALOG.avocado.sku, quantity: 3 },
          { sku: TEST_CATALOG.dragon.sku, quantity: 1, price: "250", priceReason: "client fidel" },
        ],
      }),
    );

    expect(result).toMatchObject({
      created: true,
      page: "Skin Look",
      totalAmount: "840.00",
      sheet: { status: "written", rowNumbers: [2, 3], errorCode: null },
    });
    expect(result.externalKey).toBe(`crm_form:${result.orderId}`);
    expect(result.message).toContain("rândurile 2, 3");

    const order = await orderRow(result.orderId);
    expect(order).toMatchObject({
      source: "crm_form",
      source_order_id: result.orderId,
      status: "pre_order",
      legacy_status: "1. Precomanda",
      created_by_type: "operator",
      created_by_id: OPERATOR_SKIN.id,
      page: "Skin Look",
      page_raw: "Skin",
      channel: "F",
      courier: "nova_post",
      courier_raw: "NP adresa",
      customer_name: "Client Test",
      customer_phone: "37369123456",
      delivery_address: "Str. Test 1, Chișinău",
      comment: "sună după 18",
      currency: "MDL",
      total_amount: "840.00",
      sheet_status: "written",
      sheet_row_numbers: [2, 3],
      sheet_last_error_code: null,
      conversation_id: null,
    });
    expect(order.contact_id).toEqual(expect.any(String));
    expect(order.occurred_at.toISOString()).toBe(NOW.toISOString());
    expect(order.sheet_written_at).toBeInstanceOf(Date);
    expect(order.idempotency_key).toBe(`order:v1:8:crm_form:36:${result.orderId}`);

    const lines = (
      await pool.query(
        `SELECT line_no, sku, product_name, quantity, unit_price::text AS unit_price, offer_total::text AS offer_total,
                source_code, variant FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
        [result.orderId],
      )
    ).rows;
    expect(lines).toEqual([
      { line_no: 1, sku: "SD40985", product_name: "Crema Avocado", quantity: 3, unit_price: "196.67", offer_total: "590.00", source_code: "F", variant: null },
      { line_no: 2, sku: "SD80939", product_name: "Crema dragon", quantity: 1, unit_price: "250.00", offer_total: "250.00", source_code: "F", variant: null },
    ]);

    const contact = (await pool.query(`SELECT display_name, phone, phone_normalized FROM contacts WHERE id = $1`, [order.contact_id])).rows[0];
    expect(contact).toEqual({ display_name: "Client Test", phone: "37369123456", phone_normalized: "37369123456" });

    // Foaia: rândurile cu cheia, operatorul, statutul, curierul și pagina brute.
    expect(fake.rowsWithKey(SKIN_ID, result.externalKey)).toEqual([2, 3]);
    const [first, second] = fake.snapshot(SKIN_ID).slice(1);
    expect(first).toEqual([
      "16.11.2026", "", "F", "Client Test", "37369123456", "Str. Test 1, Chișinău", "Crema Avocado", "SD40985", "",
      "3", "196.67", "1. Precomanda", "NP adresa", "Skin", "sună după 18", "590", "", "", "", result.externalKey, "Manager",
    ]);
    expect(second?.slice(6, 11)).toEqual(["Crema dragon", "SD80939", "", "1", "250"]);
    expect(fake.sheet(ONLINE_ID).rows).toEqual([]);

    expect((await runDataCoreIntegrity(pool)).failures).toEqual([]);
  });

  test("jurnalul: creare fără date personale și o linie pentru fiecare preț schimbat", async () => {
    const result = await create(
      OPERATOR_SKIN,
      body({
        name: "Ion Popescu",
        phone: "068999888",
        address: "Str. Secretă 99",
        comment: "comentariu confidențial",
        lines: [
          { sku: TEST_CATALOG.avocado.sku, quantity: 2, price: "200", priceReason: "client fidel" },
          { sku: TEST_CATALOG.dragon.sku, quantity: 1, price: "289" },
        ],
      }),
    );

    const created = await auditOf(result.orderId, CRM_FORM_AUDIT_ACTIONS.created);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ actor_type: "human", actor_id: "Manager" });
    expect(created[0]?.details).toEqual({
      username: "Manager",
      role: "operator",
      page: "Skin Look",
      channel: "F",
      courier: "nova_post",
      totalAmount: "689.00",
      lines: [
        { sku: "SD40985", quantity: 2, unitPrice: "200.00", lineTotal: "400.00" },
        { sku: "SD80939", quantity: 1, unitPrice: "289.00", lineTotal: "289.00" },
      ],
    });

    // Prețul din catalog pentru dragon (289) nu e o modificare; numai avocado are rând de modificare.
    const overrides = await auditOf(result.orderId, CRM_FORM_AUDIT_ACTIONS.priceOverride);
    expect(overrides).toHaveLength(1);
    expect(overrides[0]).toMatchObject({ actor_type: "human", actor_id: "Manager" });
    expect(overrides[0]?.details).toEqual({
      sku: "SD40985",
      quantity: 2,
      catalogUnitPrice: "235.00",
      newUnitPrice: "200.00",
      reason: "client fidel",
    });

    const serialized = JSON.stringify(await auditOf(result.orderId));
    for (const personal of ["Ion Popescu", "068999888", "37368999888", "Str. Secretă", "comentariu confidențial"]) {
      expect(serialized, personal).not.toContain(personal);
    }
  });

  test("prețul implicit: 1, 2 și 3 bucăți din oferta exactă, peste 3 prețul unitar din catalog", async () => {
    const priced = async (sku: string, quantity: number) => {
      const result = await create(OPERATOR_SKIN, body({ lines: [{ sku, quantity }] }));
      const line = (await pool.query(`SELECT unit_price::text AS unit, offer_total::text AS total FROM order_lines WHERE order_id = $1`, [result.orderId])).rows[0];
      expect(result.totalAmount).toBe(line.total);
      return [line.unit, line.total];
    };
    expect(await priced("SD40985", 1)).toEqual(["270.00", "270.00"]);
    expect(await priced("SD40985", 2)).toEqual(["235.00", "470.00"]);
    // 590 / 3 = 196,67 pe bucată, dar totalul rămâne 590,00 (nu 590,01).
    expect(await priced("SD40985", 3)).toEqual(["196.67", "590.00"]);
    expect(await priced("SD40985", 4)).toEqual(["270.00", "1080.00"]);
    expect(await priced("SD40985", 99)).toEqual(["270.00", "26730.00"]);
    expect(await priced("ONE-1", 2)).toEqual(["100.00", "200.00"]);
    expect((await runDataCoreIntegrity(pool)).failures).toEqual([]);
  });

  test("preț diferit fără motiv: respins, fără nicio scriere nicăieri; cu motiv: trece", async () => {
    const before = await counts();
    const error = await expectRefused(
      create(OPERATOR_SKIN, body({ lines: [{ sku: "SD40985", quantity: 1, price: "200" }] })),
      "invalid",
    );
    expect(error.errors).toEqual([expect.objectContaining({ field: "lines[0].priceReason" })]);
    await expectRefused(
      create(OPERATOR_SKIN, body({ lines: [{ sku: "SD40985", quantity: 1, price: "200", priceReason: "   " }] })),
      "invalid",
    );
    expect(await counts()).toEqual(before);
    expect(fake.writeCalls()).toEqual([]);

    const ok = await create(OPERATOR_SKIN, body({ lines: [{ sku: "SD40985", quantity: 1, price: "200", priceReason: "promoție de test" }] }));
    expect(ok.totalAmount).toBe("200.00");
    expect(await auditOf(ok.orderId, CRM_FORM_AUDIT_ACTIONS.priceOverride)).toHaveLength(1);
  });

  test("cereri invalide: SKU necunoscut, inactiv sau fără ofertă, telefon, linii; nimic nu se scrie", async () => {
    const before = await counts();
    const cases: Array<[Record<string, unknown>, string[]]> = [
      [{ lines: [{ sku: "NU-EXISTA", quantity: 1 }] }, ["lines[0].sku"]],
      [{ lines: [{ sku: "INACT-1", quantity: 1 }] }, ["lines[0].sku"]],
      [{ lines: [{ sku: "NOOFFER-1", quantity: 1 }] }, ["lines[0].sku"]],
      [{ lines: [{ sku: "SD40985", quantity: 0 }] }, ["lines[0].quantity"]],
      [{ lines: [{ sku: "SD40985", quantity: 100 }] }, ["lines[0].quantity"]],
      [{ lines: [] }, ["lines"]],
      [{ phone: "123" }, ["phone"]],
      [{ name: "  " }, ["name"]],
      [{ address: "" }, ["address"]],
      [{ courier: "FAN" }, ["courier"]],
      [{ source: "Z" }, ["source"]],
      [{ idempotencyKey: "x" }, ["idempotencyKey"]],
      [{ phone: "1", name: "", lines: [{ sku: "NU-EXISTA", quantity: 1 }] }, ["phone", "name"]],
    ];
    for (const [overrides, fields] of cases) {
      const error = await expectRefused(create(OPERATOR_SKIN, body(overrides)), "invalid");
      expect(error.errors.map((entry) => entry.field), JSON.stringify(overrides)).toEqual(fields);
    }
    expect(await counts()).toEqual(before);
    expect(fake.calls).toEqual([]);
  });

  test("același contact pentru același telefon, chiar dacă telefonul e scris diferit", async () => {
    const a = await create(OPERATOR_SKIN, body({ phone: "069123456" }));
    const b = await create(OPERATOR_SKIN, body({ phone: "+373 69 123 456", name: "Alt Nume" }));
    const contacts = (await pool.query(`SELECT id FROM contacts`)).rows;
    expect(contacts).toHaveLength(1);
    expect((await orderRow(a.orderId)).contact_id).toBe(contacts[0].id);
    expect((await orderRow(b.orderId)).contact_id).toBe(contacts[0].id);
    expect((await orderRow(b.orderId)).customer_name).toBe("Alt Nume");
  });

  test("textul din formular ajunge curățat în baza de date (aceeași curățare ca la import)", async () => {
    const result = await create(
      OPERATOR_SKIN,
      body({ name: "  Ion\u00A0\u00A0Popescu\u200B ", address: "Str.\n  Test   1", comment: "   " }),
    );
    const order = await orderRow(result.orderId);
    expect(order.customer_name).toBe("Ion Popescu");
    expect(order.delivery_address).toBe("Str. Test 1");
    expect(order.comment).toBeNull();
  });
});

describe("drepturile pe roluri", () => {
  test("operatorul creează pe pagina lui (fără `page` sau cu `page`) și e refuzat pe cealaltă", async () => {
    const own = await create(OPERATOR_SKIN, body());
    expect(own.page).toBe("Skin Look");
    const explicit = await create(OPERATOR_SKIN, body({ page: "Skin Look" }));
    expect(explicit.page).toBe("Skin Look");
    const online = await create(OPERATOR_ONLINE, body({ page: "Online" }));
    expect(online.page).toBe("Online");
    expect(fake.rowsWithKey(ONLINE_ID, online.externalKey)).toEqual([2]);

    const before = await counts();
    await expectRefused(create(OPERATOR_SKIN, body({ page: "Online" })), "forbidden");
    await expectRefused(create(OPERATOR_ONLINE, body({ page: "Skin Look" })), "forbidden");
    expect(await counts()).toEqual(before);
  });

  test("apelurile (Operator) și ownerul creează pe ambele pagini; nu pot omite pagina", async () => {
    for (const who of [CALLER, OWNER, ENV_OWNER]) {
      const skin = await create(who, body({ page: "Skin Look" }));
      const online = await create(who, body({ page: "Online" }));
      expect([skin.page, online.page], who.username).toEqual(["Skin Look", "Online"]);
      expect((await orderRow(skin.orderId)).created_by_id).toBe(who.id);
      expect((await orderRow(skin.orderId)).created_by_type).toBe("operator");
      const error = await expectRefused(create(who, body()), "invalid");
      expect(error.errors.map((entry) => entry.field)).toEqual(["page"]);
    }
  });

  test("logistica, conținutul și contabilitatea nu pot crea comenzi, pe nicio pagină", async () => {
    const before = await counts();
    for (const role of ["logistics", "content", "accounting"] as const) {
      const who = user({ id: randomUUID(), username: role, role, page: null });
      for (const page of ["Skin Look", "Online", undefined]) {
        await expectRefused(create(who, body(page === undefined ? {} : { page })), "forbidden");
      }
    }
    expect(await counts()).toEqual(before);
    expect(fake.calls).toEqual([]);
  });

  test("un cont inactiv sau o pagină inventată nu trece", async () => {
    await expectRefused(create(user({ active: false }), body()), "forbidden");
    await expectRefused(create(OWNER, body({ page: "Altceva" })), "invalid");
    expect(await counts()).toMatchObject({ orders: 0, audit: 0 });
  });
});

describe("idempotența", () => {
  test("aceeași cheie de două ori: o comandă, un rând în foaie, al doilea răspuns spune că exista deja", async () => {
    const payload = body();
    const first = await create(OPERATOR_SKIN, payload);
    const second = await create(OPERATOR_SKIN, payload);

    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, orderId: first.orderId, totalAmount: first.totalAmount });
    expect(second.sheet).toEqual(first.sheet);
    expect(second.message).toContain("deja salvată");
    expect(await counts()).toMatchObject({ orders: 1, lines: 1, contacts: 1 });
    expect(await auditOf(first.orderId, CRM_FORM_AUDIT_ACTIONS.created)).toHaveLength(1);
    expect(fake.writeCalls()).toHaveLength(1);
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(1);
  });

  test("cereri paralele cu aceeași cheie: tot o singură comandă și un singur rând în foaie", async () => {
    const payload = body();
    const results = await Promise.all([1, 2, 3, 4].map(() => create(OPERATOR_SKIN, payload)));
    expect(new Set(results.map((result) => result.orderId)).size).toBe(1);
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(await counts()).toMatchObject({ orders: 1, lines: 1 });
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(1);
  });

  test("retrimiterea unei comenzi rămase în reîncercare nu mai atinge foaia", async () => {
    fake.failures.write = 1;
    const payload = body();
    const first = await create(OPERATOR_SKIN, payload);
    expect(first.sheet.status).toBe("retry");
    const callsBefore = fake.calls.length;

    const again = await create(OPERATOR_SKIN, payload);

    expect(again).toMatchObject({ created: false, orderId: first.orderId, sheet: { status: "retry" } });
    expect(fake.calls.length).toBe(callsBefore);
  });

  test("chei diferite sau conturi diferite cu aceeași cheie dau comenzi diferite", async () => {
    const payload = body();
    const a = await create(OPERATOR_SKIN, payload);
    const b = await create(OPERATOR_SKIN, body());
    const c = await create(CALLER, { ...payload, page: "Skin Look" });
    expect(new Set([a.orderId, b.orderId, c.orderId]).size).toBe(3);
    expect(await counts()).toMatchObject({ orders: 3 });
  });
});

describe("foaia CRM", () => {
  test("pagina fără foaie configurată: refuz clar și nimic salvat", async () => {
    const onlySkin = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: fake.api });
    const error = await expectRefused(create(OPERATOR_ONLINE, body(), onlySkin), "sheet_not_configured");
    expect(error.message).toContain("CRM_ONLINE_SHEET_ID");
    expect(error.message).toContain("Comanda nu a fost salvată");
    const skin = await expectRefused(
      create(OPERATOR_SKIN, body(), createCrmSheetWriter({ spreadsheetIds: {}, sheets: fake.api })),
      "sheet_not_configured",
    );
    expect(skin.message).toContain("CRM_SKIN_SHEET_ID");
    expect(await counts()).toMatchObject({ orders: 0, contacts: 0, audit: 0 });
    expect(fake.calls).toEqual([]);
  });

  test("eșec la foaie: comanda rămâne în baza de date, `retry` + excepție + încercare jurnalizată; apoi reîncercarea scrie o singură dată", async () => {
    fake.failures.write = 1;
    const result = await create(OPERATOR_SKIN, body());

    expect(result.created).toBe(true);
    expect(result.sheet).toEqual({ status: "retry", rowNumbers: null, errorCode: "sheet_write_failed:503" });
    expect(result.message).toContain("nu o introduce a doua oară");
    expect(fake.sheet(SKIN_ID).rows).toEqual([]);
    const order = await orderRow(result.orderId);
    expect(order).toMatchObject({ sheet_status: "retry", sheet_last_error_code: "sheet_write_failed:503", sheet_row_numbers: null });
    expect(await exceptionsOf(result.orderId)).toEqual([
      expect.objectContaining({ code: CRM_FORM_EXCEPTION_CODES.sheetWriteFailed, status: "open" }),
    ]);
    expect((await auditOf(result.orderId, CRM_FORM_AUDIT_ACTIONS.sheetWriteFailed)).map((row) => row.details)).toEqual([
      { attempt: 1, errorCode: "sheet_write_failed:503" },
    ]);

    // Bucla: scrie comanda o singură dată și închide excepția.
    const report = await retryFormSheetWrites(pool, writer);
    expect(report).toEqual({ attempted: 1, written: 1, retry: 0, needsOperator: 0, skipped: 0 });
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(1);
    expect(fake.rowsWithKey(SKIN_ID, result.externalKey)).toEqual([2]);
    expect(await orderRow(result.orderId)).toMatchObject({ sheet_status: "written", sheet_row_numbers: [2], sheet_last_error_code: null });
    expect(await exceptionsOf(result.orderId)).toEqual([
      expect.objectContaining({ code: CRM_FORM_EXCEPTION_CODES.sheetWriteFailed, status: "resolved" }),
    ]);

    // O a doua rulare nu mai găsește nimic de reîncercat și nu dublează rândul.
    expect(await retryFormSheetWrites(pool, writer)).toEqual({ attempted: 0, written: 0, retry: 0, needsOperator: 0, skipped: 0 });
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(1);
  });

  test("operatorul din rândul reîncercat e cel care a creat comanda, nu un cont al buclei", async () => {
    fake.failures.write = 1;
    const result = await create(ENV_OWNER, body({ page: "Online" }));
    expect(result.sheet.status).toBe("retry");
    await retryFormSheetWrites(pool, writer);
    const written = fake.snapshot(ONLINE_ID)[1]!;
    expect(written[written.length - 1]).toBe("Owner-env");
  });

  test("după 5 încercări eșuate comanda trece la operator, cu a doua excepție, și nu se mai reîncearcă", async () => {
    fake.failures.write = 100;
    const result = await create(OPERATOR_SKIN, body());
    expect(result.sheet.status).toBe("retry");
    for (let attempt = 2; attempt <= 4; attempt += 1) {
      const report = await retryFormSheetWrites(pool, writer);
      expect(report, `încercarea ${attempt}`).toMatchObject({ attempted: 1, retry: 1, needsOperator: 0 });
    }
    expect(await orderRow(result.orderId)).toMatchObject({ sheet_status: "retry" });

    const last = await retryFormSheetWrites(pool, writer);
    expect(last).toEqual({ attempted: 1, written: 0, retry: 0, needsOperator: 1, skipped: 0 });
    expect(await orderRow(result.orderId)).toMatchObject({
      sheet_status: "needs_operator",
      sheet_last_error_code: "sheet_write_failed:503",
    });
    expect((await exceptionsOf(result.orderId)).map((row) => [row.code, row.status]).sort()).toEqual([
      [CRM_FORM_EXCEPTION_CODES.sheetWriteExhausted, "open"],
      [CRM_FORM_EXCEPTION_CODES.sheetWriteFailed, "open"],
    ]);
    expect((await auditOf(result.orderId, CRM_FORM_AUDIT_ACTIONS.sheetWriteFailed)).map((row) => row.details)).toEqual(
      [1, 2, 3, 4, 5].map((attempt) => ({ attempt, errorCode: "sheet_write_failed:503" })),
    );

    // Nu mai e candidat; chiar și cu foaia reparată, nu se mai scrie singură.
    fake.failures.write = 0;
    expect(await retryFormSheetWrites(pool, writer)).toEqual({ attempted: 0, written: 0, retry: 0, needsOperator: 0, skipped: 0 });
    expect(fake.sheet(SKIN_ID).rows).toEqual([]);
    expect((await attemptFormOrderSheetWrite(pool, writer, result.orderId)).attempted).toBe(false);
  });

  test("CRM Online fără `External key` și `Operator`: comanda se salvează, nu se scrie nimic, eroarea e `sheet_missing_headers`", async () => {
    makeFixture(ONLINE_HEADERS_TODAY);
    const result = await create(OPERATOR_ONLINE, body());

    expect(result.created).toBe(true);
    expect(result.sheet).toEqual({
      status: "retry",
      rowNumbers: null,
      errorCode: "sheet_missing_headers:external_key,operator",
    });
    expect(fake.writeCalls()).toEqual([]);
    expect(fake.sheet(ONLINE_ID).rows).toEqual([]);
    expect(await orderRow(result.orderId)).toMatchObject({ sheet_last_error_code: "sheet_missing_headers:external_key,operator" });

    // Proprietarul completează coloanele: următoarea rundă scrie comanda.
    makeFixture(ONLINE_HEADERS_READY);
    const fixed = await retryFormSheetWrites(pool, writer);
    expect(fixed).toMatchObject({ attempted: 1, written: 1 });
    expect(fake.rowsWithKey(ONLINE_ID, result.externalKey)).toEqual([2]);
  });

  test("răspuns pierdut după ce rândul a ajuns în foaie: se recunoaște după cheie, fără dublură", async () => {
    const realWrite = fake.api.spreadsheets.values.batchUpdate;
    let thrown = false;
    fake.api.spreadsheets.values.batchUpdate = async (params) => {
      const response = await realWrite(params);
      if (!thrown) {
        thrown = true;
        throw Object.assign(new Error("Deadline exceeded"), { code: "ETIMEDOUT" });
      }
      return response;
    };

    const result = await create(OPERATOR_SKIN, body());

    expect(result.sheet).toEqual({ status: "written", rowNumbers: [2], errorCode: null });
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(1);
    expect(await exceptionsOf(result.orderId)).toEqual([]);
    expect(await auditOf(result.orderId, CRM_FORM_AUDIT_ACTIONS.sheetWriteFailed)).toEqual([]);
  });

  test("o scriere rămasă în `writing` sau `pending` mai mult de 5 minute se reia; una recentă nu", async () => {
    // O comandă al cărei proces s-a oprit după ce rândul a ajuns în foaie: bucla îl recunoaște și nu îl dublează.
    const interrupted = await create(OPERATOR_SKIN, body());
    await pool.query(
      `UPDATE orders SET sheet_status = 'writing', sheet_row_numbers = NULL, sheet_written_at = NULL,
              updated_at = now() - interval '10 minutes' WHERE id = $1`,
      [interrupted.orderId],
    );
    // O comandă rămasă în `pending` (procesul s-a oprit înainte de scriere): rândul nu există în foaie, iar comanda e veche.
    fake.failures.write = 1;
    const stalePending = await create(OPERATOR_SKIN, body());
    expect(stalePending.sheet.status).toBe("retry");
    await pool.query(
      `UPDATE orders SET sheet_status = 'pending', updated_at = now() - interval '10 minutes' WHERE id = $1`,
      [stalePending.orderId],
    );
    // Aceeași situație, dar recentă: altcineva o scrie chiar acum.
    const fresh = await create(OPERATOR_SKIN, body());
    await pool.query(
      `UPDATE orders SET sheet_status = 'writing', sheet_row_numbers = NULL, sheet_written_at = NULL, updated_at = now() WHERE id = $1`,
      [fresh.orderId],
    );
    const appendsBefore = fake.writeCalls().length;

    const report = await retryFormSheetWrites(pool, writer);

    expect(report).toEqual({ attempted: 2, written: 2, retry: 0, needsOperator: 0, skipped: 0 });
    // O singură scriere nouă (comanda „pending” care nu era în foaie); cealaltă se recunoaște după cheie.
    expect(fake.writeCalls()).toHaveLength(appendsBefore + 1);
    expect((await orderRow(interrupted.orderId)).sheet_status).toBe("written");
    expect((await orderRow(stalePending.orderId)).sheet_status).toBe("written");
    expect((await orderRow(fresh.orderId)).sheet_status).toBe("writing");
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(3);
  });

  test("bucla lasă pe loc comenzile paginilor fără foaie configurată, fără să le numere ca încercări", async () => {
    fake.failures.write = 1;
    const result = await create(OPERATOR_ONLINE, body());
    expect(result.sheet.status).toBe("retry");
    const onlySkin = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: fake.api });

    const report = await retryFormSheetWrites(pool, onlySkin);

    expect(report).toEqual({ attempted: 0, written: 0, retry: 0, needsOperator: 0, skipped: 1 });
    expect(await auditOf(result.orderId, CRM_FORM_AUDIT_ACTIONS.sheetWriteFailed)).toHaveLength(1);
    expect((await readSheetState(pool, result.orderId))?.status).toBe("retry");
  });
});

describe("locul rândului în foaie și conflictele de scriere", () => {
  /** Un alt cont scrie în același rând, imediat după scrierea noastră: rândul ne e înlocuit cu al lui. */
  function overwriteAfterWrite(rowNumbers: number[]): void {
    fake.hooks.afterWrite = () => {
      for (const rowNumber of rowNumbers) {
        const row = crmDataRow("S777", "Alt Client");
        row[19] = "alt:cheie";
        fake.sheet(SKIN_ID).rows[rowNumber - 2] = row;
      }
      fake.hooks.afterWrite = undefined;
    };
  }

  test("CRM Skin cu rânduri pregătite (formule în G și P): comanda se scrie fără G și P, formulele rămân, importul leagă comanda cu liniile neschimbate", async () => {
    // Tabelul de prețuri din foaie dă aceleași denumiri ca în catalog.
    const prices = { SD40985: "Crema Avocado", SD80939: "Crema dragon" };
    makeFixture(ONLINE_HEADERS_READY, [], preparedSkinRows(2, 45, prices));

    const result = await create(OPERATOR_SKIN, body({ lines: [{ sku: "SD40985", quantity: 2 }, { sku: "SD80939", quantity: 1 }] }));

    expect(result.sheet).toEqual({ status: "written", rowNumbers: [2, 3], errorCode: null });
    const rows = fake.sheet(SKIN_ID).rows;
    expect(rows[0]?.[6]).toMatchObject({ formula: "=IFERROR(VLOOKUP(H2;Pret!$B$2:$C$1585;2;0))" });
    expect(rows[1]?.[15]).toMatchObject({ formula: '=IF(J3="";"";J3*K3)' });
    for (const rowNumber of [2, 3]) {
      const requested = fake.requestedRow(SKIN_ID, rowNumber);
      expect(requested[6], `G${rowNumber}`).toBeUndefined();
      expect(requested[15], `P${rowNumber}`).toBeUndefined();
      expect(requested[7], `H${rowNumber}`).toEqual(expect.any(String));
    }
    // Formula din G a calculat denumirile din Articol; ale celorlalte rânduri pregătite rămân goale.
    expect(fake.snapshot(SKIN_ID).slice(1, 4).map((row) => row[6])).toEqual(["Crema Avocado", "Crema dragon", ""]);

    expect(fake.runIdScript(SKIN_ID, "S", 9101)).toEqual(["S9101"]);
    const run = await runCrmImport(["--crm", "all", "--source", "sheets"], {
      pool,
      sheets: fake.api,
      spreadsheetIds: { skin: SKIN_ID, online: ONLINE_ID },
      now: () => NOW,
    });
    expect(run.report.totals).toMatchObject({ imported: 0, linked: 1, errored: 0 });
    expect(run.results.flatMap((entry) => entry.outcomes)).toEqual([
      expect.objectContaining({ id: "S9101", action: "linked", changedFields: ["source_row"] }),
    ]);
    // Liniile din formular rămân (cu totalul exact), nu sunt rescrise de import.
    const lines = (await pool.query(`SELECT product_name, offer_total::text AS total FROM order_lines WHERE order_id = $1 ORDER BY line_no`, [result.orderId])).rows;
    expect(lines).toEqual([
      { product_name: "Crema Avocado", total: "470.00" },
      { product_name: "Crema dragon", total: "289.00" },
    ]);
  });

  test("CRM Online cu rânduri pregătite și formule în P: comanda ajunge pe primul rând liber, formula rămâne, importul o leagă", async () => {
    makeFixture(ONLINE_HEADERS_READY, preparedFormulaRows(2, 45));

    const result = await create(OPERATOR_ONLINE, body({ lines: [{ sku: "SD40985", quantity: 2 }, { sku: "SD80939", quantity: 1 }] }));

    expect(result.sheet).toEqual({ status: "written", rowNumbers: [2, 3], errorCode: null });
    const rows = fake.sheet(ONLINE_ID).rows;
    expect(rows[0]?.[15]).toEqual({ formula: "=J2*K2" });
    expect(rows[1]?.[15]).toEqual({ formula: "=J3*K3" });
    expect(rows[0]?.slice(0, 15).map(String)).toContain("Crema Avocado");
    // Restul zonei pregătite rămâne neatins; nicio cerere nu a atins coloana P.
    expect(rows.slice(2)).toEqual(preparedFormulaRows(4, 43));
    for (const rowNumber of [2, 3]) expect(fake.requestedRow(ONLINE_ID, rowNumber)[15]).toBeUndefined();

    expect(fake.runIdScript(ONLINE_ID, "D", 9201)).toEqual(["D9201"]);
    const run = await runCrmImport(["--crm", "all", "--source", "sheets"], {
      pool,
      sheets: fake.api,
      spreadsheetIds: { skin: SKIN_ID, online: ONLINE_ID },
      now: () => NOW,
    });
    expect(run.report.totals).toMatchObject({ imported: 0, linked: 1, errored: 0 });
    expect((await counts()).orders).toBe(1);
    // Totalul comenzii rămâne cel din baza de date (formula din P nu intră în el).
    expect((await orderRow(result.orderId)).total_amount).toBe("759.00");
  });

  test("altcineva a scris în același rând: nimic suprascris, retry + excepția de conflict; reîncercarea scrie o singură dată, fără dublură", async () => {
    overwriteAfterWrite([2]);

    const result = await create(OPERATOR_SKIN, body());

    expect(result.created).toBe(true);
    expect(result.sheet).toEqual({ status: "retry", rowNumbers: null, errorCode: "sheet_write_conflict:2" });
    expect(await orderRow(result.orderId)).toMatchObject({ sheet_status: "retry", sheet_last_error_code: "sheet_write_conflict:2" });
    // Excepția e cea de conflict, nu cea generică; încercarea e jurnalizată fără date personale.
    expect(await exceptionsOf(result.orderId)).toEqual([
      expect.objectContaining({ code: CRM_FORM_EXCEPTION_CODES.sheetWriteConflict, status: "open" }),
    ]);
    expect((await auditOf(result.orderId, CRM_FORM_AUDIT_ACTIONS.sheetWriteFailed)).map((row) => row.details)).toEqual([
      { attempt: 1, errorCode: "sheet_write_conflict:2" },
    ]);
    // O singură scriere a plecat; rândul celuilalt e neatins și rândul nostru nu mai există în foaie.
    expect(fake.writes).toHaveLength(1);
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(1);
    expect(fake.sheet(SKIN_ID).rows[0]?.[3]).toBe("Alt Client");
    expect(fake.rowsWithKey(SKIN_ID, result.externalKey)).toEqual([]);

    // Reîncercarea caută întâi cheia, nu o găsește și scrie pe următorul rând liber.
    const report = await retryFormSheetWrites(pool, writer);
    expect(report).toEqual({ attempted: 1, written: 1, retry: 0, needsOperator: 0, skipped: 0 });
    expect(fake.rowsWithKey(SKIN_ID, result.externalKey)).toEqual([3]);
    expect(fake.sheet(SKIN_ID).rows[0]?.[3]).toBe("Alt Client");
    expect(await orderRow(result.orderId)).toMatchObject({ sheet_status: "written", sheet_row_numbers: [3], sheet_last_error_code: null });
    expect(await exceptionsOf(result.orderId)).toEqual([
      expect.objectContaining({ code: CRM_FORM_EXCEPTION_CODES.sheetWriteConflict, status: "resolved" }),
    ]);

    // A doua rundă nu mai are ce face și nu dublează nimic.
    expect(await retryFormSheetWrites(pool, writer)).toEqual({ attempted: 0, written: 0, retry: 0, needsOperator: 0, skipped: 0 });
    expect(fake.writes).toHaveLength(2);
    expect(fake.rowsWithKey(SKIN_ID, result.externalKey)).toEqual([3]);
  });

  test("rândurile comenzii există în foaie, dar recitirea nu le vede: conflict raportat; reîncercarea le recunoaște după cheie, fără altă scriere", async () => {
    fake.hooks.overrideGet = (params) => (/!T\d+:T\d+$/.test(params.range) ? [] : undefined);

    const result = await create(OPERATOR_SKIN, body());

    expect(result.sheet).toMatchObject({ status: "retry", errorCode: "sheet_write_conflict:2" });
    expect(fake.rowsWithKey(SKIN_ID, result.externalKey)).toEqual([2]);

    fake.hooks.overrideGet = undefined;
    const report = await retryFormSheetWrites(pool, writer);

    expect(report).toEqual({ attempted: 1, written: 1, retry: 0, needsOperator: 0, skipped: 0 });
    expect(fake.writes).toHaveLength(1);
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(1);
    expect(await orderRow(result.orderId)).toMatchObject({ sheet_status: "written", sheet_row_numbers: [2] });
    expect(await exceptionsOf(result.orderId)).toEqual([
      expect.objectContaining({ code: CRM_FORM_EXCEPTION_CODES.sheetWriteConflict, status: "resolved" }),
    ]);
  });

  test("din 3 rânduri ale comenzii unul e al altcuiva: comanda nu se consideră scrisă și, după 5 încercări, trece la operator", async () => {
    overwriteAfterWrite([3]);

    const result = await create(
      OPERATOR_SKIN,
      body({ lines: [{ sku: "SD40985", quantity: 2 }, { sku: "SD80939", quantity: 1 }, { sku: "ONE-1", quantity: 1 }] }),
    );

    expect(result.sheet).toMatchObject({ status: "retry", errorCode: "sheet_write_conflict:3" });
    expect(fake.rowsWithKey(SKIN_ID, result.externalKey)).toEqual([2, 4]);

    // Reîncercarea găsește numai 2 din 3 rânduri: nu le declară scrise și nu le dublează.
    for (let attempt = 2; attempt <= 4; attempt += 1) {
      const report = await retryFormSheetWrites(pool, writer);
      expect(report, `încercarea ${attempt}`).toMatchObject({ attempted: 1, written: 0, retry: 1 });
      expect(await orderRow(result.orderId)).toMatchObject({
        sheet_status: "retry",
        sheet_last_error_code: "sheet_write_conflict:found_2_of_3",
      });
    }
    const last = await retryFormSheetWrites(pool, writer);
    expect(last).toMatchObject({ attempted: 1, needsOperator: 1 });
    expect(fake.writes).toHaveLength(1);
    expect(fake.rowsWithKey(SKIN_ID, result.externalKey)).toEqual([2, 4]);
    expect((await exceptionsOf(result.orderId)).map((row) => [row.code, row.status]).sort()).toEqual([
      [CRM_FORM_EXCEPTION_CODES.sheetWriteConflict, "open"],
      [CRM_FORM_EXCEPTION_CODES.sheetWriteExhausted, "open"],
    ]);
  });

  test("trei comenzi salvate deodată iau rânduri diferite în foaie, fără conflict", async () => {
    const results = await Promise.all([1, 2, 3].map(() => create(OPERATOR_SKIN, body())));

    expect(results.map((entry) => entry.sheet.status)).toEqual(["written", "written", "written"]);
    expect(new Set(results.flatMap((entry) => entry.sheet.rowNumbers ?? [])).size).toBe(3);
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(3);
    for (const entry of results) expect(fake.rowsWithKey(SKIN_ID, entry.externalKey)).toHaveLength(1);
  });
});

describe("runda completă: formular → foaie → ID S/D → import", () => {
  const importRun = () =>
    runCrmImport(["--crm", "all", "--source", "sheets"], {
      pool,
      sheets: fake.api,
      spreadsheetIds: { skin: SKIN_ID, online: ONLINE_ID },
      now: () => NOW,
    });

  test("importul leagă rândul de comanda din formular: 0 comenzi noi, 0 dubluri, comanda își păstrează originea", async () => {
    const skin = await create(
      OPERATOR_SKIN,
      body({
        lines: [
          { sku: TEST_CATALOG.avocado.sku, quantity: 3 },
          { sku: TEST_CATALOG.dragon.sku, quantity: 2, price: "230", priceReason: "pachet" },
        ],
      }),
    );
    const online = await create(OPERATOR_ONLINE, body({ phone: "068111222", name: "Client Online", courier: "Posta", source: "L" }));
    expect([skin.sheet.status, online.sheet.status]).toEqual(["written", "written"]);

    // Scriptul foii pune ID-ul S / D rândurilor cu External key.
    expect(fake.runIdScript(SKIN_ID, "S", 9101)).toEqual(["S9101"]);
    expect(fake.runIdScript(ONLINE_ID, "D", 9201)).toEqual(["D9201"]);

    const first = await importRun();
    expect(first.report.totals).toMatchObject({ imported: 0, linked: 2, updated: 0, skipped: 0, rejected: 0, errored: 0 });
    const outcomes = first.results.flatMap((result) => result.outcomes);
    expect(outcomes.map((outcome) => [outcome.id, outcome.action, outcome.exceptions])).toEqual([
      ["S9101", "linked", []],
      ["D9201", "linked", []],
    ]);
    // Nimic nu s-a schimbat în afară de legătură: câmpurile comenzii se potrivesc cu rândul din foaie.
    expect(outcomes.map((outcome) => outcome.changedFields)).toEqual([["source_row"], ["source_row"]]);

    expect((await counts()).orders).toBe(2);
    const records = (await pool.query(`SELECT source, source_order_id, order_id FROM legacy_import_records ORDER BY source_order_id`)).rows;
    expect(records).toEqual([
      { source: "crm_online", source_order_id: "D9201", order_id: online.orderId },
      { source: "crm_skin", source_order_id: "S9101", order_id: skin.orderId },
    ]);
    const linked = await orderRow(skin.orderId);
    expect(linked).toMatchObject({
      source: "crm_form",
      source_order_id: skin.orderId,
      created_by_type: "operator",
      created_by_id: OPERATOR_SKIN.id,
      status: "pre_order",
      legacy_status: "1. Precomanda",
      total_amount: "1050.00",
    });
    // Liniile nu s-au rescris: totalul exact (590) și numerele de linie rămân.
    const lines = (await pool.query(`SELECT line_no, unit_price::text AS unit, offer_total::text AS total, source_code FROM order_lines WHERE order_id = $1 ORDER BY line_no`, [skin.orderId])).rows;
    expect(lines).toEqual([
      { line_no: 1, unit: "196.67", total: "590.00", source_code: "F" },
      { line_no: 2, unit: "230.00", total: "460.00", source_code: "F" },
    ]);
    expect((await runDataCoreIntegrity(pool)).failures).toEqual([]);

    // A doua rulare: nimic de făcut.
    const second = await importRun();
    expect(second.report.totals).toMatchObject({ imported: 0, linked: 0, updated: 0, skipped: 2, errored: 0 });
    expect((await counts()).orders).toBe(2);
  });

  test("o comandă din formular care ajunge în foaie abia la reîncercare se leagă la fel", async () => {
    fake.failures.write = 1;
    const result = await create(OPERATOR_SKIN, body());
    expect(result.sheet.status).toBe("retry");
    expect((await importRun()).report.totals).toMatchObject({ imported: 0, linked: 0 });

    await retryFormSheetWrites(pool, writer);
    fake.runIdScript(SKIN_ID, "S", 9301);
    const run = await importRun();

    expect(run.report.totals).toMatchObject({ imported: 0, linked: 1, errored: 0 });
    expect((await counts()).orders).toBe(1);
    expect((await pool.query(`SELECT order_id FROM legacy_import_records`)).rows).toEqual([{ order_id: result.orderId }]);
  });
});
