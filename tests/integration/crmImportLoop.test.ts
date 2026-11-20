import { randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import {
  CrmImportCliError,
  LOOP_LOCK_KEY,
  MAX_LOOP_SECONDS,
  MIN_LOOP_SECONDS,
  runCrmImport,
  runCrmImportLoop,
  type CrmImportLoopDependencies,
} from "../../scripts/crm-import.js";
import { createCrmSheetWriter, type CrmSheetWriter } from "../../src/crm/crmSheetWriter.js";
import { createCrmOrder, type CrmOrderUser } from "../../src/crm/orderCreation.js";
import { CRM_SPREADSHEETS } from "../../src/import/crmSheetSource.js";
import {
  ONLINE_HEADERS_READY,
  SKIN_HEADERS,
  createFakeSheets,
} from "../helpers/fakeCrmSheets.js";
import { TEST_CATALOG, createTestDatabase, seedCatalog, type TestDatabase } from "../helpers/crmTestDb.js";

const SKIN_ID = "skin-sheet";
const ONLINE_ID = "online-sheet";
const NOW = new Date("2026-11-16T10:00:00.000Z");
const OPERATOR: CrmOrderUser = {
  id: "11111111-1111-4111-8111-111111111111",
  username: "Manager",
  role: "operator",
  page: "Skin Look",
  active: true,
};

const CRM_ROW = [
  "03.10.2026", "S9001", "F", "Client Test 01", "+37360000001", "Str. Test 1", "Crema 24K Golden", "SD58031", "",
  "1", "320", "1. Precomanda", "", "Skin", "", "320", "", "", "", "", "",
];

let database: TestDatabase;
let pool: Pool;
let fake: ReturnType<typeof createFakeSheets>;
let writer: CrmSheetWriter;
let info: string[];
let errors: string[];
let sleeps: number[];

function makeFixture(): void {
  fake = createFakeSheets([
    { spreadsheetId: SKIN_ID, headers: SKIN_HEADERS, rows: [] },
    { spreadsheetId: ONLINE_ID, headers: ONLINE_HEADERS_READY, rows: [] },
  ]);
  writer = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: fake.api });
  info = [];
  errors = [];
  sleeps = [];
}

function loopDeps(overrides: Partial<CrmImportLoopDependencies> = {}): CrmImportLoopDependencies {
  return {
    pool,
    sheets: fake.api,
    spreadsheetIds: { skin: SKIN_ID, online: ONLINE_ID },
    sheetWriter: writer,
    now: () => NOW,
    log: (line) => info.push(line),
    logError: (line) => errors.push(line),
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    ...overrides,
  };
}

const createFormOrder = (key = randomUUID()) =>
  createCrmOrder({ pool, writer, now: () => NOW }, OPERATOR, {
    idempotencyKey: key,
    phone: "069123456",
    name: "Client Test",
    address: "Str. Test 1",
    courier: "Victor",
    source: "F",
    lines: [{ sku: TEST_CATALOG.avocado.sku, quantity: 1 }],
  });

const orderCount = async (): Promise<number> =>
  (await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM orders")).rows[0]!.count;

beforeAll(async () => {
  database = await createTestDatabase("loop");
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

describe("argumentele --loop", () => {
  test("minim 60 de secunde, cel mult o zi, numai număr întreg", async () => {
    expect(MIN_LOOP_SECONDS).toBe(60);
    for (const value of ["59", "0", "-60", "abc", "60.5", "", "1e3", "60s", String(MAX_LOOP_SECONDS + 1)]) {
      await expect(runCrmImportLoop(["--loop", value], loopDeps({ maxRounds: 1 })), value).rejects.toBeInstanceOf(
        CrmImportCliError,
      );
    }
    await expect(runCrmImportLoop(["--loop"], loopDeps({ maxRounds: 1 }))).rejects.toThrow();
    expect(fake.calls).toEqual([]);
    // 60 și o zi sunt valori bune.
    for (const value of ["60", String(MAX_LOOP_SECONDS)]) {
      await expect(runCrmImportLoop(["--loop", value], loopDeps({ maxRounds: 1 })), value).resolves.toMatchObject({ rounds: 1 });
    }
  });

  test("bucla rulează numai importul `--crm all --source sheets`: refuză --csv, --dry-run, --report și alt --crm/--source", async () => {
    for (const extra of [["--csv", "x.csv"], ["--dry-run"], ["--report", "out"], ["--crm", "skin"], ["--source", "csv"]]) {
      await expect(runCrmImportLoop(["--loop", "60", ...extra], loopDeps({ maxRounds: 1 })), extra.join(" ")).rejects.toBeInstanceOf(
        CrmImportCliError,
      );
    }
    for (const extra of [[], ["--crm", "all"], ["--source", "sheets"], ["--crm", "all", "--source", "sheets"]]) {
      await expect(runCrmImportLoop(["--loop", "60", ...extra], loopDeps({ maxRounds: 1 })), extra.join(" ")).resolves.toMatchObject({
        rounds: 1,
        ran: 1,
      });
    }
  });

  test("o rulare singulară nu acceptă --loop; fără --loop comportamentul rămâne cel de până acum", async () => {
    await expect(runCrmImport(["--loop", "60", "--crm", "all", "--source", "sheets"], { pool, sheets: fake.api })).rejects.toBeInstanceOf(
      CrmImportCliError,
    );
    const run = await runCrmImport(["--crm", "all", "--source", "sheets"], {
      pool,
      sheets: fake.api,
      spreadsheetIds: { skin: SKIN_ID, online: ONLINE_ID },
      now: () => NOW,
    });
    expect(run.report.totals).toMatchObject({ imported: 0, errored: 0 });
    expect(run.report.sourceKind).toBe("sheets");
  });

  test("foile citite: cele din CRM_*_SHEET_ID când sunt date, altfel cele din CRM_SPREADSHEETS", async () => {
    const requested: string[] = [];
    const spy = {
      spreadsheets: {
        values: {
          get: async (params: { spreadsheetId: string }) => {
            requested.push(params.spreadsheetId);
            return { data: { values: [SKIN_HEADERS] } };
          },
        },
      },
    };
    await runCrmImport(["--crm", "all", "--source", "sheets", "--dry-run"], { pool, sheets: spy as never, now: () => NOW }).catch(() => undefined);
    expect(requested[0]).toBe(CRM_SPREADSHEETS.skin.spreadsheetId);

    requested.length = 0;
    await runCrmImport(["--crm", "all", "--source", "sheets", "--dry-run"], {
      pool,
      sheets: spy as never,
      spreadsheetIds: { skin: "copie-skin", online: undefined },
      now: () => NOW,
    }).catch(() => undefined);
    expect(requested[0]).toBe("copie-skin");
  });
});

describe("bucla", () => {
  test("rulează de mai multe ori, doarme între runde (nu și după ultima) și jurnalizează fiecare import", async () => {
    fake.sheet(SKIN_ID).rows.push([...CRM_ROW]);

    const summary = await runCrmImportLoop(["--loop", "120"], loopDeps({ maxRounds: 3 }));

    expect(summary).toEqual({ rounds: 3, ran: 3, skipped: 0, failed: 0 });
    expect(sleeps).toEqual([120_000, 120_000]);
    expect(info.filter((line) => line.includes("import:"))).toEqual([
      "[2026-11-16T10:00:00.000Z] import: importate 1, legate 0, actualizate 0, sărite 0, respinse 0, erori 0",
      "[2026-11-16T10:00:00.000Z] import: importate 0, legate 0, actualizate 0, sărite 1, respinse 0, erori 0",
      "[2026-11-16T10:00:00.000Z] import: importate 0, legate 0, actualizate 0, sărite 1, respinse 0, erori 0",
    ]);
    expect(errors).toEqual([]);
    expect(await orderCount()).toBe(1);
  });

  test("o eroare la o rulare se jurnalizează și bucla continuă", async () => {
    fake.sheet(SKIN_ID).rows.push([...CRM_ROW]);
    fake.failures.get = 1;

    const summary = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2 }));

    expect(summary).toEqual({ rounds: 2, ran: 2, skipped: 0, failed: 1 });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Eroare la import: The service is currently unavailable.");
    expect(info.filter((line) => line.includes("import: importate 1"))).toHaveLength(1);
    expect(await orderCount()).toBe(1);
  });

  test("antet greșit într-o foaie: eroarea se jurnalizează fără date personale și bucla merge mai departe", async () => {
    fake.sheet(SKIN_ID).headers = ["Alt", "Antet"];
    const summary = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2 }));
    expect(summary).toEqual({ rounds: 2, ran: 2, skipped: 0, failed: 2 });
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("Antet neașteptat în foaia CRM skin");
    expect(errors[0]).not.toContain("Client");
  });

  test("o rundă nu începe dacă precedenta e în curs: lock-ul advisory luat de altcineva sare runda, fără să citească foile", async () => {
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext($1))", [LOOP_LOCK_KEY]);
      const skipped = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2 }));
      expect(skipped).toEqual({ rounds: 2, ran: 0, skipped: 2, failed: 0 });
      expect(fake.calls).toEqual([]);
      expect(info.filter((line) => line.includes("rularea precedentă e încă în curs"))).toHaveLength(2);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext($1))", [LOOP_LOCK_KEY]);
      holder.release();
    }
    const after = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));
    expect(after).toEqual({ rounds: 1, ran: 1, skipped: 0, failed: 0 });
  });

  test("două bucle pe aceeași bază: cât timp prima importă, a doua își sare runda", async () => {
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realGet = fake.api.spreadsheets.values.get;
    let blocked = false;
    fake.api.spreadsheets.values.get = async (params) => {
      if (!blocked) {
        blocked = true;
        entered();
        await gate;
      }
      return realGet(params);
    };

    const first = runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));
    await inside;
    const second = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));
    expect(second).toEqual({ rounds: 1, ran: 0, skipped: 1, failed: 0 });

    release();
    expect(await first).toEqual({ rounds: 1, ran: 1, skipped: 0, failed: 0 });
  });

  test("lock-ul se eliberează după fiecare rundă, și când importul dă eroare", async () => {
    fake.failures.get = 1;
    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));
    const probe = await pool.connect();
    try {
      const free = await probe.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [LOOP_LOCK_KEY]);
      expect(free.rows[0]?.locked).toBe(true);
      await probe.query("SELECT pg_advisory_unlock(hashtext($1))", [LOOP_LOCK_KEY]);
    } finally {
      probe.release();
    }
  });

  test("semnalul de oprire încheie bucla după runda în curs; un semnal deja dat nu pornește nicio rundă", async () => {
    const stop = new AbortController();
    const summary = await runCrmImportLoop(
      ["--loop", "60"],
      loopDeps({
        signal: stop.signal,
        // Fără `sleep` de test: se folosește cel real, care se întrerupe la semnal.
        sleep: undefined,
        log: (line) => {
          info.push(line);
          if (line.includes("import:")) stop.abort();
        },
      }),
    );
    expect(summary.rounds).toBe(1);

    const already = new AbortController();
    already.abort();
    expect(await runCrmImportLoop(["--loop", "60"], loopDeps({ signal: already.signal }))).toEqual({
      rounds: 0,
      ran: 0,
      skipped: 0,
      failed: 0,
    });
  });
});

describe("reîncercarea scrierilor din formular, în buclă", () => {
  test("după import, bucla scrie în foaie comanda rămasă în `retry`, o singură dată", async () => {
    fake.failures.write = 1;
    const result = await createFormOrder();
    expect(result.sheet.status).toBe("retry");

    const summary = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2 }));

    expect(summary).toEqual({ rounds: 2, ran: 2, skipped: 0, failed: 0 });
    expect(info.filter((line) => line.includes("formular → foaie"))).toEqual([
      "[2026-11-16T10:00:00.000Z] formular → foaie: încercări 1, scrise 1, rămase în reîncercare 0, trecute la operator 0, lăsate pe loc 0",
    ]);
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(1);
    expect(fake.rowsWithKey(SKIN_ID, result.externalKey)).toEqual([2]);
    expect((await pool.query(`SELECT sheet_status FROM orders`)).rows).toEqual([{ sheet_status: "written" }]);
  });

  test("un import căzut nu oprește reîncercarea scrierilor", async () => {
    fake.failures.write = 1;
    await createFormOrder();
    // Prima citire a foilor (importul) dă eroare; citirile writerului vin după și reușesc.
    fake.failures.get = 1;

    const summary = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1 }));

    expect(summary).toEqual({ rounds: 1, ran: 1, skipped: 0, failed: 1 });
    expect(errors[0]).toContain("Eroare la import");
    expect(info.some((line) => line.includes("încercări 1, scrise 1"))).toBe(true);
    expect(fake.sheet(SKIN_ID).rows).toHaveLength(1);
  });

  test("după 5 încercări eșuate (prima de la salvare + 4 din buclă) comanda trece la operator", async () => {
    fake.failures.write = 100;
    const result = await createFormOrder();
    expect(result.sheet.status).toBe("retry");

    const summary = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 6 }));

    expect(summary).toMatchObject({ rounds: 6, failed: 0 });
    const retryLines = info.filter((line) => line.includes("formular → foaie"));
    expect(retryLines).toHaveLength(4);
    expect(retryLines[0]).toContain("încercări 1, scrise 0, rămase în reîncercare 1, trecute la operator 0");
    expect(retryLines[3]).toContain("încercări 1, scrise 0, rămase în reîncercare 0, trecute la operator 1");
    expect((await pool.query(`SELECT sheet_status FROM orders`)).rows).toEqual([{ sheet_status: "needs_operator" }]);
    expect(fake.sheet(SKIN_ID).rows).toEqual([]);
    const exceptions = (await pool.query<{ code: string }>(`SELECT code FROM exceptions ORDER BY code`)).rows.map((row) => row.code);
    expect(exceptions).toEqual(["crm_form_sheet_write_exhausted", "crm_form_sheet_write_failed"]);
  });

  test("fără writer configurat bucla importă, spune că reîncercarea e oprită și nu atinge comenzile din formular", async () => {
    fake.failures.write = 1;
    const result = await createFormOrder();
    expect(result.sheet.status).toBe("retry");

    const summary = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2, sheetWriter: undefined }));

    expect(summary).toEqual({ rounds: 2, ran: 2, skipped: 0, failed: 0 });
    expect(info.filter((line) => line.includes("reîncercarea scrierilor din formular e oprită"))).toHaveLength(1);
    expect((await pool.query(`SELECT sheet_status FROM orders`)).rows).toEqual([{ sheet_status: "retry" }]);
    expect(fake.sheet(SKIN_ID).rows).toEqual([]);
  });

  test("bucla întreagă: comandă din formular → foaie → ID S → importul o leagă, fără comenzi noi", async () => {
    const result = await createFormOrder();
    expect(result.sheet.status).toBe("written");
    expect(fake.runIdScript(SKIN_ID, "S", 9101)).toEqual(["S9101"]);

    const summary = await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2 }));

    expect(summary).toEqual({ rounds: 2, ran: 2, skipped: 0, failed: 0 });
    expect(info.filter((line) => line.includes("import:"))[0]).toContain("importate 0, legate 1");
    expect(info.filter((line) => line.includes("import:"))[1]).toContain("importate 0, legate 0, actualizate 0, sărite 1");
    expect(await orderCount()).toBe(1);
    expect((await pool.query(`SELECT source_order_id, order_id FROM legacy_import_records`)).rows).toEqual([
      { source_order_id: "S9101", order_id: result.orderId },
    ]);
  });
});

describe("jurnalul buclei", () => {
  test("nu conține date personale", async () => {
    fake.failures.write = 1;
    await createFormOrder();
    fake.sheet(SKIN_ID).rows.push([...CRM_ROW]);
    await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 2 }));
    const text = [...info, ...errors].join("\n");
    for (const personal of ["Client Test", "069123456", "37369123456", "+37360000001", "Str. Test", "Crema 24K"]) {
      expect(text, personal).not.toContain(personal);
    }
  });

  test("fără log de test scrie pe stdout și stderr", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await runCrmImportLoop(["--loop", "60"], loopDeps({ maxRounds: 1, log: undefined, logError: undefined }));
      expect(out.mock.calls.map((call) => String(call[0])).some((text) => text.includes("import: importate 0"))).toBe(true);
    } finally {
      out.mockRestore();
    }
  });
});
