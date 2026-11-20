import { randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { createCrmSheetWriter } from "../../src/crm/crmSheetWriter.js";
import { createStatusSheetClient, syncStatusWrites, type StatusSheetClient } from "../../src/crm/crmStatusSheetSync.js";
import { createCrmOrder } from "../../src/crm/orderCreation.js";
import { CRM_STATUS_EXCEPTION_CODES, STATUS_ACTION_DEFINITIONS, type StatusAction } from "../../src/crm/orderStatusActions.js";
import { changeOrderStatus } from "../../src/crm/orderStatusService.js";
import { createTestDatabase, seedCatalog, TEST_CATALOG, type TestDatabase } from "../helpers/crmTestDb.js";
import { SKIN_HEADERS, ONLINE_HEADERS_READY, createFakeSheets, type FakeCell, type FakeFormula } from "../helpers/fakeCrmSheets.js";
import { OPERATOR_SKIN, OWNER, STATUS_TEST_PERSONAL, seedStatusOrder, sheetRow, statusCell } from "../helpers/crmStatusFixtures.js";

const SKIN_ID = "skin-sheet";
const ONLINE_ID = "online-sheet";
const NOW = new Date("2026-11-16T10:00:00.000Z");

let database: TestDatabase;
let pool: Pool;
let fake: ReturnType<typeof createFakeSheets>;
let client: StatusSheetClient;

function makeFixture(): void {
  fake = createFakeSheets([
    { spreadsheetId: SKIN_ID, headers: SKIN_HEADERS, rows: [] },
    { spreadsheetId: ONLINE_ID, headers: ONLINE_HEADERS_READY, rows: [] },
  ]);
  client = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api });
}

const change = (orderId: string, action: StatusAction, who = OWNER) =>
  changeOrderStatus({ pool, sheetConfigured: () => true }, who, orderId, { action, idempotencyKey: randomUUID() });

const sync = (options: { limit?: number } = {}, using: StatusSheetClient = client) => syncStatusWrites(pool, using, options);

/** Pune rândurile unei comenzi în foaia Skin și întoarce numerele lor. */
function putRows(sheetId: string, rows: FakeCell[][]): number[] {
  const sheet = fake.sheet(sheetId);
  return rows.map((row) => {
    sheet.rows.push(row);
    return sheet.rows.length + 1;
  });
}

async function writeOf(orderId: string) {
  return (
    await pool.query<{ status: string; attempts: number; last_error: string | null; from_legacy_status: string; to_legacy_status: string }>(
      `SELECT status, attempts, last_error, from_legacy_status, to_legacy_status FROM crm_status_sheet_writes WHERE order_id = $1 ORDER BY created_at, id`,
      [orderId],
    )
  ).rows;
}

async function exceptionsOf(orderId: string) {
  return (await pool.query<{ code: string; status: string; details: string }>(`SELECT code, status, details FROM exceptions WHERE order_id = $1 ORDER BY code`, [orderId])).rows;
}

/** Ce s-a trimis la foaie: numai cererile de scriere (`values.batchUpdate`). */
const writeRanges = (): string[] => fake.writes.flatMap((write) => write.data.map((entry) => entry.range));

const readsOf = (range: RegExp): number => fake.calls.filter((call) => call.method === "get" && range.test(call.range)).length;

beforeAll(async () => {
  database = await createTestDatabase("status_sync");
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

describe("scrierea statusului în coloana L", () => {
  test("un singur batchUpdate, numai pe celula L a rândului; formulele din G și P și restul rândului rămân neatinse", async () => {
    const formulaG: FakeFormula = { formula: "=IFERROR(VLOOKUP(H2;Pret!$B$2:$C$1585;2;0))", evaluate: () => "Crema 24K Golden" };
    const formulaP: FakeFormula = { formula: "=IF(J2=\"\";\"\";J2*K2)", evaluate: () => 320 };
    const row = sheetRow("S9101");
    row[6] = formulaG;
    row[15] = formulaP;
    putRows(SKIN_ID, [row, sheetRow("S9102")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9101", rows: [2] });
    await change(id, "on_hold");
    const before = JSON.parse(JSON.stringify(fake.sheet(SKIN_ID).rows)) as FakeCell[][];

    const report = await sync();

    expect(report).toEqual({ attempted: 1, written: 1, conflict: 0, retry: 0, needsOperator: 0, skipped: 0 });
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]!.spreadsheetId).toBe(SKIN_ID);
    expect(fake.writes[0]!.data).toEqual([{ range: "'Precomenzi'!L2", values: [["16. In asteptare"]] }]);
    expect(fake.writeCalls()).toHaveLength(1);
    // Formulele rămân formule; celelalte celule ale rândului și rândul vecin sunt identice.
    const after = fake.sheet(SKIN_ID).rows;
    expect(after[0]![6]).toBe(formulaG);
    expect(after[0]![15]).toBe(formulaP);
    const expected = before[0]!.map((cell, index) => (index === 11 ? "16. In asteptare" : cell));
    expect(JSON.parse(JSON.stringify(after[0]))).toEqual(expected);
    expect(JSON.parse(JSON.stringify(after[1]))).toEqual(before[1]);
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("16. In asteptare");
    expect(statusCell(fake.snapshot(SKIN_ID), 3)).toBe("1. Precomanda");

    expect(await writeOf(id)).toEqual([
      { status: "written", attempts: 0, last_error: null, from_legacy_status: "1. Precomanda", to_legacy_status: "16. In asteptare" },
    ]);
    expect(await exceptionsOf(id)).toEqual([]);
  });

  test("comanda cu mai multe rânduri: toate rândurile ei, într-o singură cerere; rândurile altor comenzi rămân", async () => {
    putRows(SKIN_ID, [sheetRow("S9102"), sheetRow("S9103"), sheetRow("S9102"), sheetRow("S9102")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9102", rows: [2, 4, 5] });
    await change(id, "cancel");

    const report = await sync();

    expect(report.written).toBe(1);
    expect(fake.writes).toHaveLength(1);
    expect(writeRanges()).toEqual(["'Precomenzi'!L2", "'Precomenzi'!L4", "'Precomenzi'!L5"]);
    const snapshot = fake.snapshot(SKIN_ID);
    expect([2, 3, 4, 5].map((row) => statusCell(snapshot, row))).toEqual(["4. Anulat", "1. Precomanda", "4. Anulat", "4. Anulat"]);
    expect((await writeOf(id))[0]).toMatchObject({ status: "written" });
  });

  test("fiecare dintre cele șapte valori ajunge în foaie exact așa cum o scriu operatorii", async () => {
    const cases: Array<[StatusAction, string, string]> = [
      ["on_hold", "pre_order", "1. Precomanda"],
      ["call_again", "on_hold", "16. In asteptare"],
      ["no_answer", "pre_order", "1. Precomanda"],
      ["cancel", "pre_order", "1. Precomanda"],
      ["handover", "pre_order", "1. Precomanda"],
      ["returned_physically", "handed_to_courier_legacy", "3. Livrat"],
      ["exchange_returned", "handed_to_courier_legacy", "3. Livrat"],
    ];
    for (const [action, status, legacy] of cases) {
      const order = await seedStatusOrder(pool, { status, legacyStatus: legacy });
      const [rowNumber] = putRows(SKIN_ID, [sheetRow(order.crmId!, legacy)]);
      await change(order.id, action);

      await sync();

      expect(statusCell(fake.snapshot(SKIN_ID), rowNumber!), action).toBe(STATUS_ACTION_DEFINITIONS[action].sheetValue);
      expect((await writeOf(order.id))[0], action).toMatchObject({ status: "written" });
    }
  });

  test("comparația cu foaia ignoră majusculele și spațiile în plus (aceeași normalizare ca la import)", async () => {
    putRows(SKIN_ID, [sheetRow("S9104", "  1.   PRECOMANDA ")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9104" });
    await change(id, "no_answer");

    await sync();

    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("15. Nu a raspuns");
    expect((await writeOf(id))[0]).toMatchObject({ status: "written" });
  });

  test("o schimbare nescrisă încă, urmată de alta, scrie în foaie numai valoarea finală, o singură dată", async () => {
    putRows(SKIN_ID, [sheetRow("S9105")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9105" });
    await change(id, "on_hold");
    await change(id, "cancel");

    await sync();

    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]!.data).toEqual([{ range: "'Precomenzi'!L2", values: [["4. Anulat"]] }]);
    expect(await writeOf(id)).toEqual([expect.objectContaining({ status: "written", from_legacy_status: "1. Precomanda", to_legacy_status: "4. Anulat" })]);
  });

  test("a doua rulare nu mai face nimic: rândul scris nu se mai atinge", async () => {
    putRows(SKIN_ID, [sheetRow("S9106")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9106" });
    await change(id, "on_hold");
    await sync();
    fake.calls.length = 0;
    fake.writes.length = 0;

    const again = await sync();

    expect(again).toEqual({ attempted: 0, written: 0, conflict: 0, retry: 0, needsOperator: 0, skipped: 0 });
    expect(fake.calls).toEqual([]);
  });
});

describe("găsirea rândurilor comenzii", () => {
  test("comanda din formular, încă fără ID S/D, se găsește după `External key` (crm_form:<id>)", async () => {
    const writer = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api });
    const created = await createCrmOrder({ pool, writer, now: () => NOW }, OPERATOR_SKIN, {
      idempotencyKey: randomUUID(),
      phone: "069123456",
      name: "Client Test",
      address: "Str. Test 1",
      courier: "Victor",
      source: "F",
      lines: [{ sku: TEST_CATALOG.avocado.sku, quantity: 2 }],
    });
    expect(created.sheet.status).toBe("written");
    expect(fake.rowsWithKey(SKIN_ID, created.externalKey)).toEqual([2]);
    await change(created.orderId, "no_answer", OPERATOR_SKIN);
    fake.writes.length = 0;

    const report = await sync();

    expect(report.written).toBe(1);
    expect(fake.writes[0]!.data).toEqual([{ range: "'Precomenzi'!L2", values: [["15. Nu a raspuns"]] }]);
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("15. Nu a raspuns");
    expect((await writeOf(created.orderId))[0]).toMatchObject({ status: "written" });
  });

  test("comanda din formular cu mai multe linii: toate rândurile aceleiași chei", async () => {
    const writer = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api });
    const created = await createCrmOrder({ pool, writer, now: () => NOW }, OPERATOR_SKIN, {
      idempotencyKey: randomUUID(),
      phone: "069123456",
      name: "Client Test",
      address: "Str. Test 1",
      courier: "Victor",
      source: "F",
      lines: [
        { sku: TEST_CATALOG.avocado.sku, quantity: 1 },
        { sku: TEST_CATALOG.dragon.sku, quantity: 1 },
      ],
    });
    expect(fake.rowsWithKey(SKIN_ID, created.externalKey)).toEqual([2, 3]);
    await change(created.orderId, "cancel", OPERATOR_SKIN);
    fake.writes.length = 0;

    await sync();

    expect(writeRanges()).toEqual(["'Precomenzi'!L2", "'Precomenzi'!L3"]);
  });

  test("după ce scriptul foii pune ID-ul S și importul leagă comanda, rândurile se găsesc după ID", async () => {
    const writer = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api });
    const created = await createCrmOrder({ pool, writer, now: () => NOW }, OPERATOR_SKIN, {
      idempotencyKey: randomUUID(),
      phone: "069123456",
      name: "Client Test",
      address: "Str. Test 1",
      courier: "Victor",
      source: "F",
      lines: [{ sku: TEST_CATALOG.avocado.sku, quantity: 1 }],
    });
    fake.runIdScript(SKIN_ID, "S", 9301);
    await pool.query(
      `INSERT INTO legacy_import_records (source, source_order_id, order_id, source_fingerprint, raw) VALUES ('crm_skin', 'S9301', $1, 'fp', '{"rows":[{"row":2,"cells":[]}]}'::jsonb)`,
      [created.orderId],
    );
    await change(created.orderId, "cancel", OPERATOR_SKIN);
    fake.writes.length = 0;

    expect((await sync()).written).toBe(1);
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("4. Anulat");
  });

  test("comanda AI (altă sursă) se găsește după `source_order_id`, sau după `<sursă>:<id>` când acesta lipsește", async () => {
    const withKey = await seedStatusOrder(pool, { crmId: null, source: "F", sourceOrderId: "meta:ai-77", legacyStatus: "19. Inregistrat" });
    const withoutKey = await seedStatusOrder(pool, { crmId: null, source: "F", sourceOrderId: null, legacyStatus: "19. Inregistrat" });
    putRows(SKIN_ID, [sheetRow("", "19. Inregistrat", "meta:ai-77"), sheetRow("", "19. Inregistrat", `F:${withoutKey.id}`)]);
    await change(withKey.id, "on_hold");
    await change(withoutKey.id, "cancel");

    const report = await sync();

    expect(report.written).toBe(2);
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("16. In asteptare");
    expect(statusCell(fake.snapshot(SKIN_ID), 3)).toBe("4. Anulat");
  });

  test("o comandă din Online se caută numai în foaia Online", async () => {
    putRows(SKIN_ID, [sheetRow("D9001")]);
    putRows(ONLINE_ID, [sheetRow("D9001")]);
    const { id } = await seedStatusOrder(pool, { page: "Online", crmId: "D9001" });
    await change(id, "no_answer");

    await sync();

    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]!.spreadsheetId).toBe(ONLINE_ID);
    expect(statusCell(fake.snapshot(ONLINE_ID), 2)).toBe("15. Nu a raspuns");
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("1. Precomanda");
  });

  test("același ID în altă foaie sau altă comandă nu se atinge: se caută numai rândurile cu ID-ul comenzii", async () => {
    putRows(SKIN_ID, [sheetRow("S9110"), sheetRow("S9111"), sheetRow("S91100")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9111", rows: [3] });
    await change(id, "cancel");

    await sync();

    expect(writeRanges()).toEqual(["'Precomenzi'!L3"]);
  });
});

describe("conflictul cu foaia", () => {
  test("valoarea din foaie s-a schimbat: nu se scrie nimic, rândul devine `conflict`, comanda primește excepția", async () => {
    putRows(SKIN_ID, [sheetRow("S9120")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9120" });
    await change(id, "on_hold");
    // Un operator schimbă între timp statusul în foaie.
    fake.sheet(SKIN_ID).rows[0]![11] = "3. Livrat";

    const report = await sync();

    expect(report).toEqual({ attempted: 1, written: 0, conflict: 1, retry: 0, needsOperator: 0, skipped: 0 });
    expect(fake.writes).toEqual([]);
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("3. Livrat");
    expect(await writeOf(id)).toEqual([
      expect.objectContaining({ status: "conflict", attempts: 0, last_error: "sheet_status_conflict:3. Livrat" }),
    ]);
    const exceptions = await exceptionsOf(id);
    expect(exceptions).toEqual([expect.objectContaining({ code: CRM_STATUS_EXCEPTION_CODES.sheetConflict, status: "open" })]);
    expect(exceptions[0]!.details).not.toContain("3. Livrat");
    // Comanda rămâne cu statusul din CRM.
    expect((await pool.query(`SELECT status, legacy_status FROM orders WHERE id = $1`, [id])).rows[0]).toEqual({ status: "on_hold", legacy_status: "16. In asteptare" });
    // Rularea următoare nu mai încearcă nimic.
    expect(await sync()).toEqual({ attempted: 0, written: 0, conflict: 0, retry: 0, needsOperator: 0, skipped: 0 });
  });

  test("un singur rând diferit dintr-o comandă cu mai multe rânduri: niciun rând nu se scrie", async () => {
    putRows(SKIN_ID, [sheetRow("S9121"), sheetRow("S9121", "14. Apel repetat"), sheetRow("S9121")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9121", rows: [2, 3, 4] });
    await change(id, "cancel");

    const report = await sync();

    expect(report.conflict).toBe(1);
    expect(fake.writes).toEqual([]);
    expect([2, 3, 4].map((row) => statusCell(fake.snapshot(SKIN_ID), row))).toEqual(["1. Precomanda", "14. Apel repetat", "1. Precomanda"]);
    expect((await writeOf(id))[0]).toMatchObject({ status: "conflict", last_error: "sheet_status_conflict:14. Apel repetat" });
  });

  test("celula goală în foaie e tot un conflict, iar valoarea păstrată e curățată și scurtată", async () => {
    putRows(SKIN_ID, [sheetRow("S9122", ""), sheetRow("S9123", `x\u0007${"a".repeat(100)}`)]);
    const empty = await seedStatusOrder(pool, { crmId: "S9122", rows: [2] });
    const long = await seedStatusOrder(pool, { crmId: "S9123", rows: [3] });
    await change(empty.id, "cancel");
    await change(long.id, "cancel");

    await sync();

    expect((await writeOf(empty.id))[0]).toMatchObject({ status: "conflict", last_error: "sheet_status_conflict:" });
    const stored = (await writeOf(long.id))[0]!.last_error!;
    expect(stored.startsWith("sheet_status_conflict:x ")).toBe(true);
    expect(stored.length).toBe("sheet_status_conflict:".length + 60);
    expect(/[\u0000-\u001F\u007F]/.test(stored)).toBe(false);
  });

  test("celula L cu formulă nu se suprascrie niciodată: conflict, nimic scris, formula rămâne în celulă", async () => {
    const formula: FakeFormula = { formula: '="1. Precomanda"', evaluate: () => "1. Precomanda" };
    const row = sheetRow("S9127");
    row[11] = formula;
    putRows(SKIN_ID, [row]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9127" });
    await change(id, "cancel");

    const report = await sync();

    expect(report.conflict).toBe(1);
    expect(fake.writes).toEqual([]);
    expect(fake.sheet(SKIN_ID).rows[0]![11]).toBe(formula);
    expect((await writeOf(id))[0]).toMatchObject({ status: "conflict", last_error: "sheet_status_conflict:formulă în celulă" });
    expect((await exceptionsOf(id)).map((exception) => exception.code)).toEqual([CRM_STATUS_EXCEPTION_CODES.sheetConflict]);
  });

  test("dintr-o comandă cu mai multe rânduri, un singur L cu formulă oprește scrierea tuturor", async () => {
    const formula: FakeFormula = { formula: '="1. Precomanda"', evaluate: () => "1. Precomanda" };
    const withFormula = sheetRow("S9128");
    withFormula[11] = formula;
    putRows(SKIN_ID, [sheetRow("S9128"), withFormula]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9128", rows: [2, 3] });
    await change(id, "cancel");

    expect((await sync()).conflict).toBe(1);
    expect(fake.writes).toEqual([]);
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("1. Precomanda");
  });

  test("conflict deja deschis: a doua excepție de același cod nu se dublează pe aceeași comandă", async () => {
    putRows(SKIN_ID, [sheetRow("S9124", "9. Altceva")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9124" });
    await change(id, "on_hold");
    await sync();
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'written' WHERE order_id = $1`, [id]);
    await change(id, "no_answer");
    await sync();
    expect((await writeOf(id)).map((row) => row.status)).toEqual(["written", "conflict"]);
    expect(await exceptionsOf(id)).toHaveLength(1);
  });

  test("dacă rândul are deja valoarea nouă (o scriere întreruptă după trimitere), comanda e marcată scrisă fără o a doua scriere", async () => {
    putRows(SKIN_ID, [sheetRow("S9125", "16. In asteptare")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9125" });
    await change(id, "on_hold");

    const report = await sync();

    expect(report.written).toBe(1);
    expect(fake.writes).toEqual([]);
    expect((await writeOf(id))[0]).toMatchObject({ status: "written", attempts: 0 });
  });

  test("scriere pe jumătate făcută (un rând are deja valoarea nouă, altul nu): se scrie numai restul", async () => {
    putRows(SKIN_ID, [sheetRow("S9126", "4. Anulat"), sheetRow("S9126")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9126", rows: [2, 3] });
    await change(id, "cancel");

    await sync();

    expect(writeRanges()).toEqual(["'Precomenzi'!L3"]);
    expect((await writeOf(id))[0]).toMatchObject({ status: "written" });
  });
});

describe("rândul nu se găsește, foaia nu răspunde, scrierea nu se confirmă", () => {
  test("rând negăsit: reîncercare la fiecare rulare, la a cincea `needs_operator` și excepție; apoi nu se mai încearcă", async () => {
    putRows(SKIN_ID, [sheetRow("S9999")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9130", rows: [2] });
    await change(id, "cancel");

    const reports = [];
    for (let run = 1; run <= 5; run += 1) {
      reports.push(await sync());
      const [row] = await writeOf(id);
      if (run < 5) expect(row, `rularea ${run}`).toMatchObject({ status: "pending", attempts: run, last_error: "sheet_rows_not_found" });
    }

    expect(reports.map((report) => [report.retry, report.needsOperator])).toEqual([[1, 0], [1, 0], [1, 0], [1, 0], [0, 1]]);
    expect(await writeOf(id)).toEqual([expect.objectContaining({ status: "needs_operator", attempts: 5, last_error: "sheet_rows_not_found" })]);
    const exceptions = await exceptionsOf(id);
    expect(exceptions).toEqual([expect.objectContaining({ code: CRM_STATUS_EXCEPTION_CODES.sheetWriteExhausted, status: "open" })]);
    expect(fake.writes).toEqual([]);
    expect(await sync()).toEqual({ attempted: 0, written: 0, conflict: 0, retry: 0, needsOperator: 0, skipped: 0 });
    // Statusul din CRM rămâne cel ales de operator.
    expect((await pool.query(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0]).toEqual({ status: "cancelled" });
  });

  test("rândul apare în foaie între încercări: următoarea rulare îl scrie", async () => {
    const { id } = await seedStatusOrder(pool, { crmId: "S9131", rows: [2] });
    await change(id, "no_answer");
    await sync();
    expect((await writeOf(id))[0]).toMatchObject({ status: "pending", attempts: 1 });
    putRows(SKIN_ID, [sheetRow("S9131")]);

    const report = await sync();

    expect(report.written).toBe(1);
    expect((await writeOf(id))[0]).toMatchObject({ status: "written", attempts: 1, last_error: null });
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("15. Nu a raspuns");
  });

  test("foaia nu răspunde la citire: încercare numărată, cod fără text liber, apoi reușește", async () => {
    putRows(SKIN_ID, [sheetRow("S9132")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9132" });
    await change(id, "on_hold");
    fake.failures.get = 1;

    const first = await sync();
    expect(first).toMatchObject({ attempted: 1, written: 0, retry: 1 });
    expect((await writeOf(id))[0]).toMatchObject({ status: "pending", attempts: 1, last_error: "sheet_write_failed:503" });
    expect(fake.writes).toEqual([]);

    const second = await sync();
    expect(second.written).toBe(1);
    expect((await writeOf(id))[0]).toMatchObject({ status: "written", attempts: 1, last_error: null });
  });

  test("foaia refuză scrierea: încercare numărată, rândul rămâne cum era, apoi reușește", async () => {
    putRows(SKIN_ID, [sheetRow("S9133")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9133" });
    await change(id, "cancel");
    fake.failures.write = 1;

    const first = await sync();

    expect(first).toMatchObject({ retry: 1, written: 0 });
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("1. Precomanda");
    expect((await writeOf(id))[0]).toMatchObject({ status: "pending", attempts: 1, last_error: "sheet_write_failed:503" });
    expect((await sync()).written).toBe(1);
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("4. Anulat");
  });

  test("antet greșit în foaie (lipsește `Statut`): nimic nu se scrie, codul de eroare e fără text liber", async () => {
    putRows(SKIN_ID, [sheetRow("S9134")]);
    fake.sheet(SKIN_ID).headers = SKIN_HEADERS.map((header, index) => (index === 11 ? "Altceva" : header));
    const { id } = await seedStatusOrder(pool, { crmId: "S9134" });
    await change(id, "cancel");

    const report = await sync();

    expect(report.retry).toBe(1);
    expect(fake.writes).toEqual([]);
    expect((await writeOf(id))[0]).toMatchObject({ status: "pending", attempts: 1, last_error: "sheet_header_mismatch" });
  });

  test("rândurile s-au mutat între citirea foii și scriere (alt ID pe același număr de rând): nu se scrie nimic", async () => {
    putRows(SKIN_ID, [sheetRow("S9135")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9135" });
    await change(id, "cancel");
    // Citirea de verificare dinaintea scrierii (B2:T2) vede alt rând pe poziția 2.
    fake.hooks.overrideGet = (params) => (/!B2:T2$/.test(params.range) ? [["S9777", "F", "Altcineva", "", "", "", "", "", "", "", "1. Precomanda"]] : undefined);

    const report = await sync();

    expect(report.retry).toBe(1);
    expect(fake.writes).toEqual([]);
    expect((await writeOf(id))[0]).toMatchObject({ status: "pending", attempts: 1, last_error: "sheet_rows_moved" });
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("1. Precomanda");
  });

  test("valoarea din foaie se schimbă între citirea foii și scrierea: conflict, nimic scris", async () => {
    putRows(SKIN_ID, [sheetRow("S9136")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9136" });
    await change(id, "cancel");
    // Citirea de verificare dinaintea scrierii vede alt status decât citirea inițială.
    fake.hooks.overrideGet = (params) => (/!B2:T2$/.test(params.range) ? [["S9136", "F", "Cineva", "", "", "", "", "", "", "", "3. Livrat"]] : undefined);

    const report = await sync();

    expect(report.conflict).toBe(1);
    expect(fake.writes).toEqual([]);
    expect((await writeOf(id))[0]).toMatchObject({ status: "conflict", last_error: "sheet_status_conflict:3. Livrat" });
  });

  test("scrierea nu se confirmă la recitire (altcineva schimbă celula imediat): încercare numărată; rularea următoare vede conflictul", async () => {
    putRows(SKIN_ID, [sheetRow("S9137")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9137" });
    await change(id, "cancel");
    let interfered = false;
    fake.hooks.afterWrite = () => {
      if (interfered) return;
      interfered = true;
      fake.sheet(SKIN_ID).rows[0]![11] = "9. Altceva";
    };

    const first = await sync();
    expect(first.retry).toBe(1);
    expect((await writeOf(id))[0]).toMatchObject({ status: "pending", attempts: 1, last_error: "sheet_write_not_confirmed" });

    const second = await sync();
    expect(second.conflict).toBe(1);
    expect((await writeOf(id))[0]).toMatchObject({ status: "conflict", last_error: "sheet_status_conflict:9. Altceva" });
    expect(fake.writes).toHaveLength(1);
  });
});

describe("ce rulează și ce nu", () => {
  test("o singură citire a foii pe rulare, oricâte comenzi așteaptă; fără comenzi în așteptare nu se citește nimic", async () => {
    putRows(SKIN_ID, [sheetRow("S9140"), sheetRow("S9141"), sheetRow("S9142")]);
    putRows(ONLINE_ID, [sheetRow("D9140")]);
    const orders = [
      await seedStatusOrder(pool, { crmId: "S9140", rows: [2] }),
      await seedStatusOrder(pool, { crmId: "S9141", rows: [3] }),
      await seedStatusOrder(pool, { crmId: "S9142", rows: [4] }),
      await seedStatusOrder(pool, { page: "Online", crmId: "D9140", rows: [2] }),
    ];
    expect((await sync()).attempted).toBe(0);
    expect(fake.calls).toEqual([]);

    for (const order of orders) await change(order.id, "no_answer");
    fake.calls.length = 0;

    const report = await sync();

    expect(report).toMatchObject({ attempted: 4, written: 4 });
    // Antetul și coloanele B..T se citesc o dată pe foaie; pentru fiecare comandă se mai fac numai citirile de verificare.
    expect(readsOf(/^'Precomenzi'!1:1$/)).toBe(2);
    expect(readsOf(/^'Precomenzi'!B2:T$/)).toBe(2);
    expect(fake.writes).toHaveLength(4);
  });

  test("foaia unei pagini neconfigurate nu se atinge: rândurile ei rămân `pending` și se numără ca lăsate pe loc", async () => {
    putRows(SKIN_ID, [sheetRow("S9150")]);
    putRows(ONLINE_ID, [sheetRow("D9150")]);
    const skin = await seedStatusOrder(pool, { crmId: "S9150", rows: [2] });
    const online = await seedStatusOrder(pool, { page: "Online", crmId: "D9150", rows: [2] });
    await change(skin.id, "cancel");
    await change(online.id, "cancel");
    const skinOnly = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: fake.api });

    const report = await sync({}, skinOnly);

    expect(report).toEqual({ attempted: 1, written: 1, conflict: 0, retry: 0, needsOperator: 0, skipped: 1 });
    expect(fake.calls.every((call) => call.spreadsheetId === SKIN_ID)).toBe(true);
    expect((await writeOf(online.id))[0]).toMatchObject({ status: "pending", attempts: 0 });
    // Fără client Google (doar ID-uri) nicio pagină nu e configurată.
    const noApi = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: undefined });
    expect(noApi.isConfigured("Skin Look")).toBe(false);
    expect(await sync({}, noApi)).toEqual({ attempted: 0, written: 0, conflict: 0, retry: 0, needsOperator: 0, skipped: 1 });
  });

  test("numai rândurile `pending` (și cele rămase `writing` de prea mult timp) se procesează", async () => {
    putRows(SKIN_ID, [sheetRow("S9160"), sheetRow("S9161"), sheetRow("S9162"), sheetRow("S9163"), sheetRow("S9164")]);
    const orders = [];
    for (let index = 0; index < 5; index += 1) orders.push(await seedStatusOrder(pool, { crmId: `S916${index}`, rows: [index + 2] }));
    for (const order of orders) await change(order.id, "cancel");
    // 0 = pending; 1 = writing proaspăt (alt proces lucrează); 2 = writing abandonat; 3 = conflict; 4 = needs_operator.
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'writing' WHERE order_id = $1`, [orders[1]!.id]);
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'writing', updated_at = now() - interval '10 minutes' WHERE order_id = $1`, [orders[2]!.id]);
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'conflict' WHERE order_id = $1`, [orders[3]!.id]);
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'needs_operator' WHERE order_id = $1`, [orders[4]!.id]);

    const report = await sync();

    expect(report).toMatchObject({ attempted: 2, written: 2 });
    const statuses = await Promise.all(orders.map(async (order) => (await writeOf(order.id))[0]!.status));
    expect(statuses).toEqual(["written", "writing", "written", "conflict", "needs_operator"]);
    expect([2, 3, 4, 5, 6].map((row) => statusCell(fake.snapshot(SKIN_ID), row))).toEqual([
      "4. Anulat",
      "1. Precomanda",
      "4. Anulat",
      "1. Precomanda",
      "1. Precomanda",
    ]);
  });

  test("`limit` mărginește câte rânduri se iau la o rulare, cele mai vechi întâi", async () => {
    putRows(SKIN_ID, [sheetRow("S9170"), sheetRow("S9171"), sheetRow("S9172")]);
    const orders = [];
    for (let index = 0; index < 3; index += 1) {
      const order = await seedStatusOrder(pool, { crmId: `S917${index}`, rows: [index + 2] });
      orders.push(order);
      await change(order.id, "cancel");
    }

    expect((await sync({ limit: 2 })).attempted).toBe(2);
    expect([2, 3, 4].map((row) => statusCell(fake.snapshot(SKIN_ID), row))).toEqual(["4. Anulat", "4. Anulat", "1. Precomanda"]);
    expect((await sync({ limit: 2 })).attempted).toBe(1);
    expect(statusCell(fake.snapshot(SKIN_ID), 4)).toBe("4. Anulat");
  });

  test("două rulări deodată nu scriu același rând de două ori", async () => {
    putRows(SKIN_ID, [sheetRow("S9180")]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9180" });
    await change(id, "cancel");

    const reports = await Promise.all([sync(), sync()]);

    expect(reports.reduce((total, report) => total + report.attempted, 0)).toBe(1);
    expect(fake.writes).toHaveLength(1);
    expect((await writeOf(id))[0]).toMatchObject({ status: "written" });
  });
});

describe("fără date personale", () => {
  test("coada, excepțiile și raportul nu păstrează nume, telefon sau adresă din comandă sau din foaie", async () => {
    const row = sheetRow("S9190", "9. Altceva");
    row[3] = "Nume Din Foaie";
    row[4] = "+37369000111";
    row[5] = "Str. Din Foaie 1";
    putRows(SKIN_ID, [row]);
    const { id } = await seedStatusOrder(pool, { crmId: "S9190" });
    await change(id, "cancel");
    const missing = await seedStatusOrder(pool, { crmId: "S9191", rows: [9] });
    await change(missing.id, "cancel");

    const report = await sync();
    for (let index = 0; index < 5; index += 1) await sync();

    const dump = JSON.stringify([
      report,
      (await pool.query(`SELECT * FROM crm_status_sheet_writes`)).rows,
      (await pool.query(`SELECT * FROM exceptions`)).rows,
      (await pool.query(`SELECT * FROM audit_log`)).rows,
    ]);
    for (const personal of [STATUS_TEST_PERSONAL.name, "69777888", STATUS_TEST_PERSONAL.address, "Nume Din Foaie", "69000111", "Str. Din Foaie"]) {
      expect(dump, personal).not.toContain(personal);
    }
    expect((await exceptionsOf(id)).map((exception) => exception.code)).toEqual([CRM_STATUS_EXCEPTION_CODES.sheetConflict]);
    expect((await exceptionsOf(missing.id)).map((exception) => exception.code)).toEqual([CRM_STATUS_EXCEPTION_CODES.sheetWriteExhausted]);
  });
});
