import { randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { runCrmImport, runCrmImportLoop, type CrmImportLoopDependencies } from "../../scripts/crm-import.js";
import { createStatusSheetClient, syncStatusWrites, type StatusSheetClient } from "../../src/crm/crmStatusSheetSync.js";
import { changeOrderStatus } from "../../src/crm/orderStatusService.js";
import type { StatusAction } from "../../src/crm/orderStatusActions.js";
import { renderCrmImportReportMarkdown } from "../../src/import/crmImportReport.js";
import { createTestDatabase, type TestDatabase } from "../helpers/crmTestDb.js";
import { ONLINE_HEADERS_READY, SKIN_HEADERS, createFakeSheets, crmDataRow } from "../helpers/fakeCrmSheets.js";
import { OWNER, STATUS_TEST_PERSONAL, statusCell } from "../helpers/crmStatusFixtures.js";

const SKIN_ID = "skin-sheet";
const ONLINE_ID = "online-sheet";
const NOW = new Date("2026-11-16T10:00:00.000Z");
const ADDRESS_COLUMN = 5;

let database: TestDatabase;
let pool: Pool;
let fake: ReturnType<typeof createFakeSheets>;
let statusSheet: StatusSheetClient;
let info: string[];
let errors: string[];

function makeFixture(): void {
  fake = createFakeSheets([
    { spreadsheetId: SKIN_ID, headers: SKIN_HEADERS, rows: [crmDataRow("S9101"), crmDataRow("S9102", "Alt Client")] },
    { spreadsheetId: ONLINE_ID, headers: ONLINE_HEADERS_READY, rows: [] },
  ]);
  statusSheet = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api });
  info = [];
  errors = [];
}

const importDeps = () => ({ pool, sheets: fake.api, spreadsheetIds: { skin: SKIN_ID, online: ONLINE_ID }, now: () => NOW });

/** Un import real al ambelor foi; întoarce rezultatul foii Skin și raportul. */
async function runImport(dryRun = false) {
  const run = await runCrmImport(["--crm", "all", "--source", "sheets", ...(dryRun ? ["--dry-run"] : [])], importDeps());
  const skin = run.results.find((result) => result.crm === "skin")!;
  return { run, skin, outcome: (id: string) => skin.outcomes.find((candidate) => candidate.id === id) };
}

const orderIdOf = async (crmId: string): Promise<string> =>
  (await pool.query<{ order_id: string }>(`SELECT order_id FROM legacy_import_records WHERE source_order_id = $1`, [crmId])).rows[0]!.order_id;

const change = (orderId: string, action: StatusAction) =>
  changeOrderStatus({ pool, sheetConfigured: () => true }, OWNER, orderId, { action, idempotencyKey: randomUUID() });

const orderOf = async (id: string) =>
  (await pool.query<{ status: string; legacy_status: string; delivery_address: string }>(`SELECT status, legacy_status, delivery_address FROM orders WHERE id = $1`, [id])).rows[0]!;

const eventsOf = async (id: string) =>
  (await pool.query<{ old_status: string | null; new_status: string }>(`SELECT old_status, new_status FROM order_status_events WHERE order_id = $1 ORDER BY id`, [id])).rows;

const editAddress = (row: number, address: string): void => {
  fake.sheet(SKIN_ID).rows[row]![ADDRESS_COLUMN] = address;
};

function loopDeps(overrides: Partial<CrmImportLoopDependencies> = {}): CrmImportLoopDependencies {
  return {
    ...importDeps(),
    statusSheet,
    log: (line) => info.push(line),
    logError: (line) => errors.push(line),
    sleep: async () => undefined,
    ...overrides,
  };
}

beforeAll(async () => {
  database = await createTestDatabase("status_import");
  pool = database.pool;
}, 60_000);

afterAll(async () => {
  await database.drop();
}, 60_000);

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE orders, contacts, audit_log, exceptions CASCADE");
  makeFixture();
});

describe("importul nu readuce statusul vechi din foaie cât timp schimbarea din CRM e în coadă", () => {
  test.each(["pending", "writing", "conflict"])("rând `%s`: statusul din CRM rămâne, restul câmpurilor se importă normal, cazul e numărat", async (state) => {
    await runImport();
    const id = await orderIdOf("S9101");
    await change(id, "on_hold");
    await pool.query(`UPDATE crm_status_sheet_writes SET status = $2 WHERE order_id = $1`, [id, state]);
    editAddress(0, "Str. Nouă 7");

    const { skin, outcome } = await runImport();

    expect(skin).toMatchObject({ imported: 0, updated: 1, skipped: 1, errored: 0, statusKept: 1 });
    expect(outcome("S9101")).toMatchObject({ action: "updated", statusKept: true, changedFields: ["delivery_address"] });
    expect(outcome("S9102")).toMatchObject({ action: "skipped", statusKept: false });
    expect(await orderOf(id)).toEqual({ status: "on_hold", legacy_status: "16. In asteptare", delivery_address: "Str. Nouă 7" });
    // Niciun eveniment de status în plus: nu s-a revenit la `pre_order`.
    expect(await eventsOf(id)).toEqual([
      { old_status: null, new_status: "pre_order" },
      { old_status: "pre_order", new_status: "on_hold" },
    ]);
    const audit = await pool.query<{ details: { fields: string[] } }>(`SELECT details FROM audit_log WHERE entity_id = $1 AND action = 'crm_import_update'`, [id]);
    expect(audit.rows.map((row) => row.details.fields)).toEqual([["delivery_address"]]);
  });

  test("o altă comandă din aceeași foaie își primește statusul din foaie în aceeași rulare", async () => {
    await runImport();
    const first = await orderIdOf("S9101");
    const second = await orderIdOf("S9102");
    await change(first, "cancel");
    editAddress(0, "Str. Nouă 8");
    fake.sheet(SKIN_ID).rows[1]![11] = "3. Livrat";

    const { skin } = await runImport();

    expect(skin).toMatchObject({ updated: 2, statusKept: 1 });
    expect(await orderOf(first)).toMatchObject({ status: "cancelled", legacy_status: "4. Anulat" });
    expect(await orderOf(second)).toMatchObject({ status: "handed_to_courier_legacy", legacy_status: "3. Livrat" });
  });

  test("după `written` importul vede aceeași valoare în foaie: nimic de păstrat, nimic de revenit", async () => {
    await runImport();
    const id = await orderIdOf("S9101");
    await change(id, "on_hold");
    expect((await syncStatusWrites(pool, statusSheet)).written).toBe(1);
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("16. In asteptare");

    const { skin, outcome } = await runImport();

    expect(skin).toMatchObject({ updated: 1, statusKept: 0 });
    expect(outcome("S9101")).toMatchObject({ action: "updated", statusKept: false, changedFields: ["source_row"] });
    expect(await orderOf(id)).toMatchObject({ status: "on_hold", legacy_status: "16. In asteptare" });
    expect(await eventsOf(id)).toHaveLength(2);
    // Rularea următoare nu mai găsește nimic de făcut.
    expect((await runImport()).skin).toMatchObject({ updated: 0, skipped: 2, statusKept: 0 });
  });

  test("după `written`, o schimbare făcută direct în foaie e preluată de import ca până acum", async () => {
    await runImport();
    const id = await orderIdOf("S9101");
    await change(id, "on_hold");
    await syncStatusWrites(pool, statusSheet);
    fake.sheet(SKIN_ID).rows[0]![11] = "3. Livrat";

    await runImport();

    expect(await orderOf(id)).toMatchObject({ status: "handed_to_courier_legacy", legacy_status: "3. Livrat" });
  });

  test("`needs_operator` nu protejează statusul: foaia (unde schimbarea nu s-a scris) rămâne sursa", async () => {
    await runImport();
    const id = await orderIdOf("S9101");
    await change(id, "on_hold");
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'needs_operator' WHERE order_id = $1`, [id]);
    editAddress(0, "Str. Nouă 9");

    const { skin, outcome } = await runImport();

    expect(skin).toMatchObject({ updated: 1, statusKept: 0 });
    expect(outcome("S9101")?.changedFields.sort()).toEqual(["delivery_address", "legacy_status", "status"]);
    expect(await orderOf(id)).toMatchObject({ status: "pre_order", legacy_status: "1. Precomanda" });
  });

  test("dacă foaia are deja statusul din CRM, nu se numără ca „păstrat”", async () => {
    await runImport();
    const id = await orderIdOf("S9101");
    await change(id, "on_hold");
    fake.sheet(SKIN_ID).rows[0]![11] = "16. In asteptare";

    const { skin } = await runImport();

    expect(skin).toMatchObject({ updated: 1, statusKept: 0 });
    expect(await orderOf(id)).toMatchObject({ status: "on_hold" });
  });

  test("dry-run numără cazurile păstrate fără să scrie nimic", async () => {
    await runImport();
    const id = await orderIdOf("S9101");
    await change(id, "on_hold");
    editAddress(0, "Str. Nouă 10");
    const before = await orderOf(id);

    const { skin, outcome } = await runImport(true);

    expect(skin).toMatchObject({ dryRun: true, updated: 1, statusKept: 1 });
    expect(outcome("S9101")).toMatchObject({ statusKept: true });
    expect(await orderOf(id)).toEqual(before);
  });

  test("raportul arată câte comenzi și-au păstrat statusul din CRM, iar `totals` rămâne cu aceleași chei", async () => {
    await runImport();
    const id = await orderIdOf("S9101");
    await change(id, "on_hold");
    editAddress(0, "Str. Nouă 11");

    const { run } = await runImport();

    expect(run.report.crms.find((section) => section.crm === "skin")?.counts).toMatchObject({ updated: 1, statusKept: 1 });
    expect(run.report.crms.find((section) => section.crm === "online")?.counts).toMatchObject({ statusKept: 0 });
    expect(Object.keys(run.report.totals).sort()).toEqual(
      ["duplicateIds", "errored", "imported", "linked", "missingInSource", "rejected", "rowsWithoutId", "skipped", "updated"].sort(),
    );
    const markdown = renderCrmImportReportMarkdown(run.report);
    expect(markdown).toContain("Status păstrat din CRM (schimbare în așteptare să fie scrisă în foaie): 1");
    expect(markdown).not.toContain(STATUS_TEST_PERSONAL.name);
  });
});

describe("bucla: import, apoi scrierea statusurilor în foaie", () => {
  test("circuitul întreg: schimbare în CRM → bucla o scrie în coloana L → importul următor vede aceeași valoare și o lasă", async () => {
    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));
    const id = await orderIdOf("S9101");
    await change(id, "no_answer");
    info.length = 0;

    const summary = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2 }));

    expect(summary).toEqual({ rounds: 2, ran: 2, skipped: 0, failed: 0 });
    expect(info.filter((line) => line.includes("status → foaie"))).toEqual([
      "[2026-11-16T10:00:00.000Z] status → foaie: încercări 1, scrise 1, conflicte 0, rămase în reîncercare 0, trecute la operator 0, lăsate pe loc 0",
    ]);
    expect(errors).toEqual([]);
    expect(statusCell(fake.snapshot(SKIN_ID), 2)).toBe("15. Nu a raspuns");
    expect((await pool.query(`SELECT status FROM crm_status_sheet_writes`)).rows).toEqual([{ status: "written" }]);
    expect(await orderOf(id)).toMatchObject({ status: "no_answer", legacy_status: "15. Nu a raspuns" });
    // Runda a doua a importat rândul schimbat de scriere fără să readucă statusul vechi.
    expect(info.filter((line) => line.includes("import:"))[1]).toContain("actualizate 1");
    expect(await eventsOf(id)).toEqual([
      { old_status: null, new_status: "pre_order" },
      { old_status: "pre_order", new_status: "no_answer" },
    ]);
  });

  test("între schimbare și scriere, importul păstrează statusul din CRM și bucla o spune în jurnal", async () => {
    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));
    const id = await orderIdOf("S9101");
    await change(id, "on_hold");
    editAddress(0, "Str. Nouă 12");
    info.length = 0;

    // Fără client pentru statusuri: schimbarea rămâne în coadă, iar importul o respectă.
    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1, statusSheet: undefined }));

    expect(await orderOf(id)).toMatchObject({ status: "on_hold", legacy_status: "16. In asteptare", delivery_address: "Str. Nouă 12" });
    expect(info.some((line) => line.includes("import: status păstrat din CRM la 1 comandă"))).toBe(true);
    expect(info.some((line) => line.includes("scrierea statusurilor în foaie e oprită"))).toBe(true);
    expect(fake.writes).toEqual([]);
    expect((await pool.query(`SELECT status FROM crm_status_sheet_writes`)).rows).toEqual([{ status: "pending" }]);
  });

  test("fără cazuri păstrate, jurnalul importului nu primește linia în plus", async () => {
    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2 }));
    expect(info.some((line) => line.includes("status păstrat"))).toBe(false);
  });

  test("conflictul din foaie ajunge în jurnal ca număr; foaia rămâne neatinsă", async () => {
    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));
    const id = await orderIdOf("S9101");
    await change(id, "cancel");
    fake.sheet(SKIN_ID).rows[0]![11] = "3. Livrat";
    info.length = 0;

    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));

    expect(info.filter((line) => line.includes("status → foaie"))).toEqual([
      "[2026-11-16T10:00:00.000Z] status → foaie: încercări 1, scrise 0, conflicte 1, rămase în reîncercare 0, trecute la operator 0, lăsate pe loc 0",
    ]);
    expect(fake.writes).toEqual([]);
    // Importul preia valoarea din foaie ca până acum numai dacă nu există conflict: aici statusul din CRM rămâne.
    expect(await orderOf(id)).toMatchObject({ status: "cancelled", legacy_status: "4. Anulat" });
  });

  test("o eroare la scrierea statusurilor se jurnalizează fără date personale, iar bucla merge mai departe", async () => {
    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));
    const broken: StatusSheetClient = {
      ...statusSheet,
      isConfigured: () => {
        throw new Error("client stricat");
      },
    };
    info.length = 0;

    const summary = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2, statusSheet: broken }));

    expect(summary).toEqual({ rounds: 2, ran: 2, skipped: 0, failed: 2 });
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("Eroare la scrierea statusurilor în foaie: client stricat");
  });

  test("jurnalul buclei nu conține date personale nici când statusurile se scriu", async () => {
    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));
    const id = await orderIdOf("S9101");
    await change(id, "cancel");

    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2 }));

    const text = [...info, ...errors].join("\n");
    for (const personal of [STATUS_TEST_PERSONAL.name, "69777888", "Client Existent", "+37360000001", "Str. Existentă", "Crema 24K"]) {
      expect(text, personal).not.toContain(personal);
    }
  });
});
