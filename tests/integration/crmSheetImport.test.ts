import { readFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { CrmImportCliError, runCrmImport } from "../../scripts/crm-import.js";
import { runDataCoreIntegrity } from "../../src/db/dataCoreIntegrity.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import {
  buildCrmImportReport,
  renderCrmImportReportMarkdown,
  type CrmImportReport,
} from "../../src/import/crmImportReport.js";
import { importCrmSheet, type CrmImportResult } from "../../src/import/crmSheetImport.js";
import { persistPendingAiOrder, type PendingAiOrderDraft } from "../../src/orders/aiOrderDraft.js";
import { GoogleSheetsApiClient } from "../../src/orders/googleSheetsClient.js";
import type { ValidOrder } from "../../src/orders/types.js";
import {
  COL,
  CRM_DEFINITIONS,
  CRM_EXCEPTION_CODES,
  CRM_REJECTION_CODES,
  EXTERNAL_KEY_COLUMN,
  parseCrmSheet,
  type CrmSheetParse,
} from "../../src/import/crmSheetRows.js";
import {
  CRM_SPREADSHEETS,
  parseCsv,
  type SheetsValuesReader,
} from "../../src/import/crmSheetSource.js";

const adminUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const admin = new Pool({ connectionString: adminUrl });
const databaseNames: string[] = [];

async function createDatabase(suffix: string): Promise<Pool> {
  const name = `crm_import_${process.pid}_${suffix}`;
  databaseNames.push(name);
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = createPool(adminUrl.replace(/\/[^/]+$/, `/${name}`));
  await runMigrations(pool);
  return pool;
}

async function dropDatabase(pool: Pool, suffix: string): Promise<void> {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS crm_import_${process.pid}_${suffix}`);
}

afterAll(async () => {
  await admin.end();
});

const skinValues = parseCsv(readFileSync("fixtures/crm/skin.csv", "utf8"));
const onlineValues = parseCsv(readFileSync("fixtures/crm/online.csv", "utf8"));
const NOW = new Date("2026-11-15T22:00:00.000Z");

const skinParse = (values: string[][] = skinValues): CrmSheetParse =>
  parseCrmSheet(CRM_DEFINITIONS.skin, values);
const onlineParse = (values: string[][] = onlineValues): CrmSheetParse =>
  parseCrmSheet(CRM_DEFINITIONS.online, values);

function copyOf(values: string[][]): string[][] {
  return values.map((row) => [...row]);
}

/** Rândurile unui ID, în ordinea din foaie (referințe în copie, pentru editare). */
function rowsOf(values: string[][], id: string): string[][] {
  return values.filter((row) => row[COL.id] === id);
}

async function tableCounts(pool: Pool) {
  const result = await pool.query(
    `SELECT (SELECT count(*)::int FROM orders) AS orders,
            (SELECT count(*)::int FROM order_lines) AS lines,
            (SELECT count(*)::int FROM contacts) AS contacts,
            (SELECT count(*)::int FROM legacy_import_records) AS records,
            (SELECT count(*)::int FROM exceptions) AS exceptions,
            (SELECT count(*)::int FROM audit_log) AS audit,
            (SELECT count(*)::int FROM order_status_events) AS status_events`,
  );
  return result.rows[0] as Record<string, number>;
}

async function orderRow(pool: Pool, source: string, id: string) {
  const result = await pool.query(
    `SELECT * FROM orders WHERE source = $1 AND source_order_id = $2`,
    [source, id],
  );
  return result.rows[0];
}

const PERSONAL_DATA_MARKERS = [
  "Client Test",
  "Client Online",
  "Str. Test",
  "Str. Online",
  "Str. Noua",
  "060000",
  "069000",
  "0601000",
  "37360000",
  "37360100",
  "12ab",
];

function expectNoPersonalData(text: string): void {
  for (const marker of PERSONAL_DATA_MARKERS) {
    expect(text, `găsit „${marker}”`).not.toContain(marker);
  }
}

async function reportOf(
  pool: Pool,
  runs: Array<{ parse: CrmSheetParse; result: CrmImportResult }>,
  dryRun = false,
): Promise<CrmImportReport> {
  return buildCrmImportReport(pool, { generatedAt: NOW, dryRun, sourceKind: "csv", runs });
}

describe("fixture CSV (cazurile din plan)", () => {
  test("Skin: 18 comenzi acceptate, 5 respinse, un rând fără ID, un rând gol", () => {
    const parse = skinParse();
    expect(parse.orders).toHaveLength(18);
    expect(parse.rejections.map((item) => [item.id, item.codes])).toEqual([
      ["S9010", [CRM_REJECTION_CODES.statusUnknown]],
      ["D9011", [CRM_REJECTION_CODES.idPrefix]],
      ["S9015", [CRM_REJECTION_CODES.quantity]],
      ["S9022", [CRM_REJECTION_CODES.date]],
      ["S9023", [CRM_REJECTION_CODES.price]],
    ]);
    expect(parse.rowsWithoutId).toEqual([14]);
    expect(parse.blankRows).toBe(1);
  });

  test("Online (antet complet): 4 comenzi acceptate, 3 respinse", () => {
    const parse = onlineParse();
    expect(parse.orders).toHaveLength(4);
    expect(parse.rejections.map((item) => item.id)).toEqual(["S9105", "D9106", "D9107"]);
  });

  test("fixture-urile acoperă cele 9 statusuri, un statut necunoscut, comanda pe 3 rânduri, SKU cu NBSP și SKU gol", () => {
    const orders = [...skinParse().orders, ...onlineParse().orders];
    expect(new Set(orders.map((order) => order.status))).toEqual(
      new Set([
        "pre_order",
        "on_hold",
        "no_answer",
        "cancelled",
        "handed_to_courier_legacy",
        "refused_legacy",
        "exchange_returned_legacy",
      ]),
    );
    expect(new Set(orders.map((order) => order.legacyStatus)).size).toBe(9);
    expect(orders.find((order) => order.id === "S9002")?.lines).toHaveLength(3);
    expect(readFileSync("fixtures/crm/skin.csv", "utf8")).toContain("SD58031\u00A0");
    expect(orders.find((order) => order.id === "S9012")?.lines[0]?.sku).toBe("SD58031");
    expect(orders.find((order) => order.id === "S9013")?.lines[0]?.sku).toBe("FARA-SKU");
  });
});

describe("B05 pas 2: importul comenzilor CRM în Data Core", () => {
  let pool: Pool;
  let firstSkin: CrmImportResult;
  let firstOnline: CrmImportResult;

  beforeAll(async () => {
    pool = await createDatabase("main");
  }, 60_000);

  afterAll(async () => {
    await dropDatabase(pool, "main");
  }, 60_000);

  test("dry-run pe baza goală nu scrie nimic (nici măcar secvențe) și spune ce s-ar întâmpla", async () => {
    const before = await tableCounts(pool);
    const skin = await importCrmSheet(pool, skinParse(), { dryRun: true });
    const online = await importCrmSheet(pool, onlineParse(), { dryRun: true });

    expect(skin).toMatchObject({ dryRun: true, imported: 18, updated: 0, skipped: 0, rejected: 5, errored: 0 });
    expect(online).toMatchObject({ dryRun: true, imported: 4, updated: 0, skipped: 0, rejected: 3, errored: 0 });
    expect(skin.exceptionCounts).toEqual({
      [CRM_EXCEPTION_CODES.skuMissing]: 1,
      [CRM_EXCEPTION_CODES.phoneInvalid]: 1,
      [CRM_EXCEPTION_CODES.statusMixed]: 1,
      [CRM_EXCEPTION_CODES.courierUnknown]: 1,
    });

    expect(await tableCounts(pool)).toEqual(before);
    expect(before).toEqual({ orders: 0, lines: 0, contacts: 0, records: 0, exceptions: 0, audit: 0, status_events: 0 });
    const sequence = await pool.query(
      `SELECT last_value FROM pg_sequences WHERE sequencename = 'order_status_events_id_seq'`,
    );
    expect(sequence.rows[0].last_value).toBeNull();
  });

  test("importul real: 22 comenzi, 26 linii, 20 contacte, 4 excepții", async () => {
    firstSkin = await importCrmSheet(pool, skinParse(), { dryRun: false });
    firstOnline = await importCrmSheet(pool, onlineParse(), { dryRun: false });

    expect(firstSkin).toMatchObject({ dryRun: false, imported: 18, updated: 0, skipped: 0, rejected: 5, errored: 0 });
    expect(firstOnline).toMatchObject({ imported: 4, updated: 0, skipped: 0, rejected: 3, errored: 0 });
    expect(firstSkin.missingInSource).toEqual([]);
    expect(firstSkin.exceptionCounts).toEqual({
      [CRM_EXCEPTION_CODES.skuMissing]: 1,
      [CRM_EXCEPTION_CODES.phoneInvalid]: 1,
      [CRM_EXCEPTION_CODES.statusMixed]: 1,
      [CRM_EXCEPTION_CODES.courierUnknown]: 1,
    });
    expect(firstOnline.exceptionCounts).toEqual({});

    expect(await tableCounts(pool)).toEqual({
      orders: 22,
      lines: 26,
      contacts: 20,
      records: 22,
      exceptions: 4,
      audit: 0,
      status_events: 22,
    });
  });

  test("statusul, curierul, canalul și pagina se mapează după plan", async () => {
    type Expected = [string, string, string, string | null, string | null, string, string, string | null];
    const skin: Expected[] = [
      ["S9001", "pre_order", "1. Precomanda", null, null, "F", "Skin Look", "Skin"],
      ["S9002", "pre_order", "19. Inregistrat", null, null, "F", "Skin Look", "Skin"],
      ["S9003", "on_hold", "16. In asteptare", null, null, "L", "Skin Look", "Site"],
      ["S9004", "on_hold", "14. Apel repetat", null, null, "F", "Skin Look", "Skin"],
      ["S9005", "no_answer", "15. Nu a raspuns", null, null, "nespecificat", "Skin Look", "Skin"],
      ["S9006", "cancelled", "4. Anulat", "qcn", "Victor", "F", "Skin Look", "Skin"],
      ["S9007", "handed_to_courier_legacy", "3. Livrat", "posta_moldovei", "Posta", "F", "Skin Look", "Skin"],
      ["S9008", "refused_legacy", "5. Refuz", "fan_courier", "FAN", "F", "Skin Look", "Skin"],
      ["S9009", "exchange_returned_legacy", "18. Schimb returnat", "evs_curier", "EVS", "F", "Skin Look", "Skin"],
      ["S9017", "handed_to_courier_legacy", "3. Livrat", "posta_moldovei", "Posta", "F", "Skin Look", "Skin"],
      ["S9018", "handed_to_courier_legacy", "3. Livrat", "nova_post", "NP adresa", "F", "Skin Look", "Skin"],
      ["S9019", "handed_to_courier_legacy", "3. Livrat", "nova_post", "NP of", "F", "Skin Look", "Skin"],
      ["S9020", "handed_to_courier_legacy", "3. Livrat", null, "Curier X", "F", "Skin Look", "Skin"],
    ];
    const online: Expected[] = [
      ["D9101", "pre_order", "19. Inregistrat", "qcn", "Victor", "L", "Online", "Online"],
      ["D9102", "handed_to_courier_legacy", "3. Livrat", "posta_moldovei", "Posta", "F", "Online", "Online"],
      ["D9103", "refused_legacy", "5. Refuz", "nova_post", "NP of", "F", "Online", "Online"],
      ["D9104", "on_hold", "16. In asteptare", null, null, "F", "Online", "Online"],
    ];
    for (const [source, list] of [["crm_skin", skin], ["crm_online", online]] as const) {
      for (const [id, status, legacy, courier, courierRaw, channel, page, pageRaw] of list) {
        const row = await orderRow(pool, source, id);
        expect(row, id).toMatchObject({
          source,
          source_order_id: id,
          status,
          legacy_status: legacy,
          courier,
          courier_raw: courierRaw,
          channel,
          page,
          page_raw: pageRaw,
          created_by_type: "legacy",
          currency: "MDL",
        });
      }
    }
  });

  test("data comenzii e miezul nopții în Europe/Chisinau (vară și iarnă)", async () => {
    const summer = await orderRow(pool, "crm_skin", "S9001");
    const winter = await orderRow(pool, "crm_skin", "S9009");
    expect(summer.occurred_at.toISOString()).toBe("2026-10-02T21:00:00.000Z");
    expect(winter.occurred_at.toISOString()).toBe("2026-11-01T22:00:00.000Z");
    const single = await orderRow(pool, "crm_online", "D9103");
    expect(single.occurred_at.toISOString()).toBe("2026-11-02T22:00:00.000Z");
  });

  test("numele, telefonul și adresa sunt valorile reale; contactul se refolosește după telefon", async () => {
    const first = await orderRow(pool, "crm_skin", "S9001");
    expect(first).toMatchObject({
      customer_name: "Client Test 01",
      customer_phone: "+37360000001",
      delivery_address: "Str. Test 1, ap. 2",
    });
    const sameClient = await orderRow(pool, "crm_skin", "S9021");
    expect(sameClient.contact_id).toBe(first.contact_id);
    expect(sameClient.customer_phone).toBe("060000001");

    const spaced = await orderRow(pool, "crm_skin", "S9004");
    expect(spaced.customer_phone).toBe("+373 60 000 004");
    const contact = await pool.query(
      `SELECT display_name, phone, phone_normalized FROM contacts WHERE id = $1`,
      [spaced.contact_id],
    );
    expect(contact.rows[0]).toEqual({
      display_name: "Client Test 04",
      phone: "+373 60 000 004",
      phone_normalized: "37360000004",
    });
    const sameContact = await pool.query(
      `SELECT count(*)::int AS count FROM contacts WHERE phone_normalized = '37360000001'`,
    );
    expect(sameContact.rows[0].count).toBe(1);
  });

  test("telefon invalid: comanda intră fără contact și cu excepție", async () => {
    const row = await orderRow(pool, "crm_skin", "S9016");
    expect(row.contact_id).toBeNull();
    expect(row.customer_phone).toBe("12ab");
    const exception = await pool.query(
      `SELECT code, status FROM exceptions WHERE order_id = $1`,
      [row.id],
    );
    expect(exception.rows).toEqual([{ code: CRM_EXCEPTION_CODES.phoneInvalid, status: "open" }]);
  });

  test("liniile păstrează ordinea, varianta, SKU curățat, FARA-SKU și prețul cu virgulă; totalul vine din linii", async () => {
    const lines = async (id: string) => {
      const row = await orderRow(pool, "crm_skin", id);
      const result = await pool.query(
        `SELECT line_no, sku, product_name, variant, source_code, quantity, unit_price::text AS unit_price
         FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
        [row.id],
      );
      return { lines: result.rows, total: Number(row.total_amount) };
    };

    expect(await lines("S9002")).toEqual({
      lines: [
        { line_no: 1, sku: "C435-1", product_name: "Stik Kakashow", variant: "#1", source_code: "F", quantity: 1, unit_price: "269.00" },
        { line_no: 2, sku: "SD80939", product_name: "Crema antirid", variant: null, source_code: "O", quantity: 2, unit_price: "289.00" },
        { line_no: 3, sku: "SD46276", product_name: "Crema de fata cu colagen", variant: null, source_code: "O", quantity: 1, unit_price: "269.00" },
      ],
      total: 1116,
    });
    expect((await lines("S9012")).lines[0]).toMatchObject({ sku: "SD58031" });
    expect((await lines("S9013")).lines[0]).toMatchObject({ sku: "FARA-SKU", product_name: "Produs fara cod" });
    expect(await lines("S9014")).toMatchObject({
      lines: [{ quantity: 3, unit_price: "186.67" }],
      total: 560.01,
    });
    const online = await orderRow(pool, "crm_online", "D9104");
    expect(Number(online.total_amount)).toBe(373);
  });

  test("excepțiile ușoare au cod și detalii fără date personale", async () => {
    const result = await pool.query(
      `SELECT orders.source_order_id, exceptions.code, exceptions.details, exceptions.status
       FROM exceptions JOIN orders ON orders.id = exceptions.order_id
       ORDER BY orders.source_order_id`,
    );
    expect(result.rows.map((row) => [row.source_order_id, row.code, row.status])).toEqual([
      ["S9013", CRM_EXCEPTION_CODES.skuMissing, "open"],
      ["S9016", CRM_EXCEPTION_CODES.phoneInvalid, "open"],
      ["S9017", CRM_EXCEPTION_CODES.statusMixed, "open"],
      ["S9020", CRM_EXCEPTION_CODES.courierUnknown, "open"],
    ]);
    expectNoPersonalData(JSON.stringify(result.rows));
  });

  test("statusuri amestecate: comanda are statutul primului rând", async () => {
    const row = await orderRow(pool, "crm_skin", "S9017");
    expect(row.status).toBe("handed_to_courier_legacy");
    expect(Number(row.total_amount)).toBe(150);
  });

  test("fiecare comandă are propriul rând de import, fără telefon în `raw`", async () => {
    const records = await pool.query(
      `SELECT source, source_order_id, source_fingerprint, raw FROM legacy_import_records ORDER BY source, source_order_id`,
    );
    expect(records.rows).toHaveLength(22);
    for (const record of records.rows) {
      expect(record.source_fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(["crm_skin", "crm_online"]).toContain(record.source);
      for (const row of record.raw.rows) expect(row.cells[COL.phone]).toBeNull();
      expect(JSON.stringify(record.raw)).not.toContain("6000000");
      expect(JSON.stringify(record.raw)).not.toContain("6010000");
    }
    const parsed = skinParse().orders.find((order) => order.id === "S9001");
    const stored = records.rows.find((record) => record.source_order_id === "S9001");
    expect(stored.source_fingerprint).toBe(parsed?.fingerprint);
  });

  test("istoricul statusului începe la import; verificările de integritate trec, în afară de comanda fără contact", async () => {
    const events = await pool.query(
      `SELECT count(*)::int AS orders, min(n)::int AS min, max(n)::int AS max
       FROM (SELECT order_id, count(*) AS n FROM order_status_events GROUP BY order_id) AS per_order`,
    );
    expect(events.rows[0]).toEqual({ orders: 22, min: 1, max: 1 });
    const integrity = await runDataCoreIntegrity(pool);
    expect(integrity.failures).toEqual([{ name: "orders_without_client", count: 1 }]);
  });

  test("a doua rulare identică: 0 inserări, 0 actualizări, 0 dubluri", async () => {
    const before = await tableCounts(pool);
    const secondSkin = await importCrmSheet(pool, skinParse(), { dryRun: false });
    const secondOnline = await importCrmSheet(pool, onlineParse(), { dryRun: false });
    expect(secondSkin).toMatchObject({ imported: 0, updated: 0, skipped: 18, errored: 0, exceptionCounts: {} });
    expect(secondOnline).toMatchObject({ imported: 0, updated: 0, skipped: 4, errored: 0 });
    expect(await tableCounts(pool)).toEqual(before);

    const dry = await importCrmSheet(pool, skinParse(), { dryRun: true });
    expect(dry).toMatchObject({ imported: 0, updated: 0, skipped: 18 });
    expect(await tableCounts(pool)).toEqual(before);

    const report = await reportOf(pool, [
      { parse: skinParse(), result: secondSkin },
      { parse: onlineParse(), result: secondOnline },
    ]);
    expect(report.totals.duplicateIds).toBe(0);
  });

  test("raportul de control: diferențe 0 față de foaie pe fixture", async () => {
    const skin = skinParse();
    const online = onlineParse();
    const report = await reportOf(pool, [
      { parse: skin, result: firstSkin },
      { parse: online, result: firstOnline },
    ]);
    const [skinSection, onlineSection] = report.crms;
    expect(skinSection?.months).toEqual([
      {
        month: "2026-10",
        sheet: { orders: 8, rows: 10, sumQtyPrice: 3730, sumSuma: 3730 },
        db: { orders: 8, lines: 10, sumQtyPrice: 3730, totalAmount: 3730 },
        diff: { orders: 0, rows: 0, sumQtyPrice: 0, suma: 0 },
      },
      {
        month: "2026-11",
        sheet: { orders: 10, rows: 11, sumQtyPrice: 2320.01, sumSuma: 2320 },
        db: { orders: 10, lines: 11, sumQtyPrice: 2320.01, totalAmount: 2320.01 },
        // Singura diferență de sumă e S9014 (3 × 186,67 = 560,01, dar `suma` = 560): apare în lista de mai jos.
        diff: { orders: 0, rows: 0, sumQtyPrice: 0, suma: -0.01 },
      },
    ]);
    expect(onlineSection?.months).toEqual([
      {
        month: "2026-10",
        sheet: { orders: 2, rows: 3, sumQtyPrice: 1147, sumSuma: 1147 },
        db: { orders: 2, lines: 3, sumQtyPrice: 1147, totalAmount: 1147 },
        diff: { orders: 0, rows: 0, sumQtyPrice: 0, suma: 0 },
      },
      {
        month: "2026-11",
        sheet: { orders: 2, rows: 2, sumQtyPrice: 662, sumSuma: 662 },
        db: { orders: 2, lines: 2, sumQtyPrice: 662, totalAmount: 662 },
        diff: { orders: 0, rows: 0, sumQtyPrice: 0, suma: 0 },
      },
    ]);
    expect(skinSection?.sumaMismatches).toEqual([
      { id: "S9014", month: "2026-11", rowNumbers: [18], sumQtyPrice: 560.01, suma: 560 },
    ]);
    expect(onlineSection?.sumaMismatches).toEqual([]);
    expect(skinSection?.rowsWithoutId).toEqual([14]);
    expect(skinSection?.rejections).toHaveLength(5);
    expect(onlineSection?.rejections).toHaveLength(3);
    expect(report.totals).toEqual({
      imported: 22,
      linked: 0,
      updated: 0,
      skipped: 0,
      rejected: 8,
      errored: 0,
      rowsWithoutId: 1,
      missingInSource: 0,
      duplicateIds: 0,
    });
  });

  test("raportul (JSON și Markdown) nu conține date personale și arată rezumatul", async () => {
    const report = await reportOf(pool, [
      { parse: skinParse(), result: firstSkin },
      { parse: onlineParse(), result: firstOnline },
    ]);
    const markdown = renderCrmImportReportMarkdown(report);
    expectNoPersonalData(JSON.stringify(report));
    expectNoPersonalData(markdown);
    expect(markdown).toContain("# Raport de control");
    expect(markdown).toContain("**REAL**");
    expect(markdown).toContain("S9014");
    expect(markdown).toContain("| 2026-11 |");
    expect(markdown).toContain("crm_import_id_prefix_invalid");
    expect(markdown).toContain("Importate: 22");

    const dryMarkdown = renderCrmImportReportMarkdown(
      await reportOf(pool, [{ parse: skinParse(), result: firstSkin }], true),
    );
    expect(dryMarkdown).toContain("**DRY-RUN**");
  });

  test("schimbarea statutului: actualizare, eveniment în istoric și audit fără date personale", async () => {
    const edited = copyOf(skinValues);
    const s9001 = rowsOf(edited, "S9001")[0]!;
    s9001[COL.status] = "3. Livrat";
    s9001[COL.courier] = "Victor";
    s9001[COL.address] = "Str. Noua 9";
    const s9002b = rowsOf(edited, "S9002")[1]!;
    s9002b[COL.quantity] = "3";
    s9002b[COL.suma] = "867";
    const s9013 = rowsOf(edited, "S9013")[0]!;
    s9013[COL.price] = "160";
    s9013[COL.suma] = "160";

    const before = await tableCounts(pool);
    const parse = skinParse(edited);
    const result = await importCrmSheet(pool, parse, { dryRun: false });
    expect(result).toMatchObject({ imported: 0, updated: 3, skipped: 15, errored: 0 });
    expect(Object.fromEntries(result.outcomes.filter((o) => o.action === "updated").map((o) => [o.id, o.changedFields.sort()]))).toEqual({
      S9001: ["courier", "courier_raw", "delivery_address", "legacy_status", "status"],
      S9002: ["lines"],
      S9013: ["lines"],
    });

    const order = await orderRow(pool, "crm_skin", "S9001");
    expect(order).toMatchObject({
      status: "handed_to_courier_legacy",
      legacy_status: "3. Livrat",
      courier: "qcn",
      courier_raw: "Victor",
      delivery_address: "Str. Noua 9",
    });
    const events = await pool.query(
      `SELECT old_status, new_status FROM order_status_events WHERE order_id = $1 ORDER BY id`,
      [order.id],
    );
    expect(events.rows).toEqual([
      { old_status: null, new_status: "pre_order" },
      { old_status: "pre_order", new_status: "handed_to_courier_legacy" },
    ]);

    const second = await orderRow(pool, "crm_skin", "S9002");
    expect(Number(second.total_amount)).toBe(269 + 3 * 289 + 269);
    const secondLines = await pool.query(
      `SELECT line_no, quantity, source_code FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
      [second.id],
    );
    expect(secondLines.rows).toEqual([
      { line_no: 1, quantity: 1, source_code: "F" },
      { line_no: 2, quantity: 3, source_code: "O" },
      { line_no: 3, quantity: 1, source_code: "O" },
    ]);

    const audit = await pool.query(
      `SELECT actor_type, actor_id, action, entity_type, entity_id, details
       FROM audit_log ORDER BY created_at, entity_id`,
    );
    expect(audit.rows).toHaveLength(3);
    for (const row of audit.rows) {
      expect(row).toMatchObject({ actor_type: "system", action: "crm_import_update", entity_type: "order" });
      expect(Object.keys(row.details)).toEqual(["fields"]);
    }
    const auditOfFirst = audit.rows.find((row) => row.entity_id === order.id);
    expect([...auditOfFirst.details.fields].sort()).toEqual([
      "courier",
      "courier_raw",
      "delivery_address",
      "legacy_status",
      "status",
    ]);
    expectNoPersonalData(JSON.stringify(audit.rows));

    const stored = await pool.query(
      `SELECT source_fingerprint, raw FROM legacy_import_records WHERE order_id = $1`,
      [order.id],
    );
    expect(stored.rows[0].source_fingerprint).toBe(parse.orders.find((o) => o.id === "S9001")?.fingerprint);
    expect(stored.rows[0].raw.rows[0].cells[COL.status]).toBe("3. Livrat");

    // Excepția SKU lipsă a lui S9013 nu s-a dublat la actualizare; nimic altceva nu s-a adăugat.
    const after = await tableCounts(pool);
    expect(after).toEqual({ ...before, audit: 3, status_events: before.status_events! + 1 });
    const skuExceptions = await pool.query(
      `SELECT count(*)::int AS count FROM exceptions WHERE code = $1 AND status = 'open'`,
      [CRM_EXCEPTION_CODES.skuMissing],
    );
    expect(skuExceptions.rows[0].count).toBe(1);

    // Rulat din nou, nu mai are nimic de făcut.
    const repeat = await importCrmSheet(pool, parse, { dryRun: false });
    expect(repeat).toMatchObject({ imported: 0, updated: 0, skipped: 18 });
    expect(await tableCounts(pool)).toEqual(after);

    // După actualizare, raportul tot nu arată diferențe în comenzi, rânduri și Σ buc×preț.
    const report = await reportOf(pool, [{ parse, result: repeat }]);
    for (const month of report.crms[0]?.months ?? []) {
      expect(month.diff).toMatchObject({ orders: 0, rows: 0, sumQtyPrice: 0 });
    }
  });

  test("integritatea Data Core rămâne curată după actualizări", async () => {
    const integrity = await runDataCoreIntegrity(pool);
    expect(integrity.failures).toEqual([{ name: "orders_without_client", count: 1 }]);
  });
});

describe("B05 pas 2: cazuri limită", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = await createDatabase("edge");
  }, 60_000);

  afterAll(async () => {
    await dropDatabase(pool, "edge");
  }, 60_000);

  test("ID-ul dispărut din foaie: excepție `crm_import_missing_in_source`, comanda rămâne, fără dublare", async () => {
    await importCrmSheet(pool, skinParse(), { dryRun: false });
    const without = skinValues.filter((row) => row[COL.id] !== "S9003");
    const parse = skinParse(without);
    expect(parse.sourceIds).not.toContain("S9003");

    const dry = await importCrmSheet(pool, parse, { dryRun: true });
    expect(dry.missingInSource).toEqual(["S9003"]);
    const untouched = await pool.query(`SELECT count(*)::int AS count FROM exceptions WHERE code = $1`, [
      CRM_EXCEPTION_CODES.missingInSource,
    ]);
    expect(untouched.rows[0].count).toBe(0);

    const first = await importCrmSheet(pool, parse, { dryRun: false });
    expect(first).toMatchObject({ imported: 0, updated: 0, skipped: 17, missingInSource: ["S9003"] });
    expect(first.exceptionCounts[CRM_EXCEPTION_CODES.missingInSource]).toBe(1);

    const order = await orderRow(pool, "crm_skin", "S9003");
    expect(order).toBeDefined();
    expect(order.status).toBe("on_hold");
    const exception = await pool.query(
      `SELECT code, status, order_id FROM exceptions WHERE code = $1`,
      [CRM_EXCEPTION_CODES.missingInSource],
    );
    expect(exception.rows).toEqual([
      { code: CRM_EXCEPTION_CODES.missingInSource, status: "open", order_id: order.id },
    ]);

    await importCrmSheet(pool, parse, { dryRun: false });
    const after = await pool.query(`SELECT count(*)::int AS count FROM exceptions WHERE code = $1`, [
      CRM_EXCEPTION_CODES.missingInSource,
    ]);
    expect(after.rows[0].count).toBe(1);

    // Raportul arată lipsa: în Data Core e o comandă pe care foaia nu o mai are.
    const report = await reportOf(pool, [{ parse, result: first }]);
    expect(report.crms[0]?.missingInSource).toEqual(["S9003"]);
    expect(report.totals.missingInSource).toBe(1);
    expect(report.crms[0]?.months.find((month) => month.month === "2026-10")?.diff).toMatchObject({
      orders: -1,
      rows: -1,
      sumQtyPrice: -320,
    });
  });

  test("o comandă respinsă acum, dar deja importată, nu se atinge și nu se consideră dispărută", async () => {
    const edited = copyOf(skinValues);
    rowsOf(edited, "S9005")[0]![COL.status] = "99. Necunoscut";
    const parse = skinParse(edited);
    const result = await importCrmSheet(pool, parse, { dryRun: false });
    expect(result.rejected).toBe(6);
    expect(result.missingInSource).toEqual([]);
    expect(result.outcomes.some((outcome) => outcome.id === "S9005")).toBe(false);
    expect((await orderRow(pool, "crm_skin", "S9005")).status).toBe("no_answer");
  });

  test("la actualizare, un telefon devenit invalid păstrează contactul; un telefon nou valid schimbă contactul", async () => {
    const before = await orderRow(pool, "crm_skin", "S9006");
    const second = await orderRow(pool, "crm_skin", "S9007");
    const edited = copyOf(skinValues);
    rowsOf(edited, "S9006")[0]![COL.phone] = "nu e telefon";
    rowsOf(edited, "S9007")[0]![COL.phone] = "060000099";

    const result = await importCrmSheet(pool, skinParse(edited), { dryRun: false });
    expect(result.errored).toBe(0);
    const outcomes = Object.fromEntries(result.outcomes.filter((o) => o.action === "updated").map((o) => [o.id, o]));
    expect(outcomes.S9006?.changedFields).toEqual(["customer_phone"]);
    expect(outcomes.S9006?.exceptions).toEqual([CRM_EXCEPTION_CODES.phoneInvalid]);
    expect(outcomes.S9007?.changedFields.sort()).toEqual(["contact_id", "customer_phone"]);

    const afterInvalid = await orderRow(pool, "crm_skin", "S9006");
    expect(afterInvalid.contact_id).toBe(before.contact_id);
    expect(afterInvalid.customer_phone).toBe("nu e telefon");
    const afterNew = await orderRow(pool, "crm_skin", "S9007");
    expect(afterNew.contact_id).not.toBe(second.contact_id);
    const newContact = await pool.query(`SELECT phone_normalized FROM contacts WHERE id = $1`, [afterNew.contact_id]);
    expect(newContact.rows[0].phone_normalized).toBe("37360000099");

    // Foaia originală aduce telefoanele înapoi: comenzile revin la contactele lor inițiale.
    const restored = await importCrmSheet(pool, skinParse(), { dryRun: false });
    expect(restored).toMatchObject({ imported: 0, updated: 2, skipped: 16, errored: 0 });
    expect((await orderRow(pool, "crm_skin", "S9006")).contact_id).toBe(before.contact_id);
    expect((await orderRow(pool, "crm_skin", "S9007")).contact_id).toBe(second.contact_id);
  });

  test("dry-run pe o foaie modificată spune ce s-ar actualiza fără să scrie", async () => {
    const edited = copyOf(skinValues);
    rowsOf(edited, "S9008")[0]![COL.address] = "Str. Alta 5";
    const before = await tableCounts(pool);
    const result = await importCrmSheet(pool, skinParse(edited), { dryRun: true });
    expect(result.outcomes.filter((outcome) => outcome.action === "updated")).toEqual([
      expect.objectContaining({ id: "S9008", changedFields: ["delivery_address"] }),
    ]);
    expect(await tableCounts(pool)).toEqual(before);
    expect((await orderRow(pool, "crm_skin", "S9008")).delivery_address).toBe("Str. Test 8");
  });

  test("o eroare la o comandă o anulează întreagă și nu oprește restul", async () => {
    const values = copyOf(skinValues);
    const header = values[0]!;
    const bad = [...rowsOf(skinValues, "S9001")[0]!];
    bad[COL.id] = "S9990";
    bad[COL.phone] = "060000990";
    bad[COL.quantity] = "2000000000";
    bad[COL.price] = "5000000000";
    bad[COL.suma] = "1";
    const good = [...rowsOf(skinValues, "S9001")[0]!];
    good[COL.id] = "S9991";
    good[COL.phone] = "060000991";
    const parse = parseCrmSheet(CRM_DEFINITIONS.skin, [header, bad, good]);
    expect(parse.orders.map((order) => order.id)).toEqual(["S9990", "S9991"]);

    const result = await importCrmSheet(pool, parse, { dryRun: false });
    expect(result).toMatchObject({ imported: 1, errored: 1, updated: 0 });
    const failed = result.outcomes.find((outcome) => outcome.id === "S9990");
    expect(failed).toMatchObject({ action: "error", errorCode: "22003" });
    expect(await orderRow(pool, "crm_skin", "S9990")).toBeUndefined();
    expect(await orderRow(pool, "crm_skin", "S9991")).toBeDefined();
    const leftovers = await pool.query(
      `SELECT (SELECT count(*)::int FROM contacts WHERE phone_normalized = '37360000990') AS contact,
              (SELECT count(*)::int FROM legacy_import_records WHERE source_order_id = 'S9990') AS record`,
    );
    expect(leftovers.rows[0]).toEqual({ contact: 0, record: 0 });

    const report = await reportOf(pool, [{ parse, result }]);
    expect(report.crms[0]?.errors).toEqual([{ id: "S9990", code: "22003" }]);
    expect(report.totals.errored).toBe(1);
    expectNoPersonalData(renderCrmImportReportMarkdown(report));
  });
});

describe("B05 pas 2: rulări concurente", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = await createDatabase("race");
  }, 60_000);

  afterAll(async () => {
    await dropDatabase(pool, "race");
  }, 60_000);

  test("două rulări simultane pe aceeași foaie: fiecare comandă o singură dată", async () => {
    const parse = skinParse();
    const [a, b] = await Promise.all([
      importCrmSheet(pool, parse, { dryRun: false }),
      importCrmSheet(pool, parse, { dryRun: false }),
    ]);
    expect(a.errored + b.errored).toBe(0);
    expect(a.imported + b.imported).toBe(18);
    expect(a.skipped + b.skipped).toBe(18);
    const counts = await tableCounts(pool);
    expect(counts).toMatchObject({ orders: 18, lines: 21, contacts: 16, records: 18, exceptions: 4 });
    const report = await reportOf(pool, [{ parse, result: a }]);
    expect(report.totals.duplicateIds).toBe(0);
  });

  test("comenzi diferite cu același telefon, scrise simultan, folosesc un singur contact", async () => {
    const header = skinValues[0]!;
    const template = rowsOf(skinValues, "S9001")[0]!;
    const sheet = (id: string, phone: string, name: string): CrmSheetParse => {
      const row = [...template];
      row[COL.id] = id;
      row[COL.phone] = phone;
      row[COL.name] = name;
      return parseCrmSheet(CRM_DEFINITIONS.skin, [header, row]);
    };
    const pairs = Array.from({ length: 6 }, (_, index) => {
      const phone = `0699000${String(index).padStart(2, "0")}`;
      return [sheet(`S88${index}1`, phone, `Primul ${index}`), sheet(`S88${index}2`, phone, `Al doilea ${index}`)] as const;
    });
    const results = await Promise.all(
      pairs.flatMap(([first, second]) => [
        importCrmSheet(pool, first, { dryRun: false }),
        importCrmSheet(pool, second, { dryRun: false }),
      ]),
    );
    expect(results.every((result) => result.errored === 0 && result.imported === 1)).toBe(true);
    const contacts = await pool.query(
      `SELECT count(*)::int AS count FROM contacts WHERE phone_normalized LIKE '3736990%'`,
    );
    expect(contacts.rows[0].count).toBe(6);
    const orders = await pool.query(
      `SELECT count(DISTINCT contact_id)::int AS contacts, count(*)::int AS orders
       FROM orders WHERE source_order_id LIKE 'S88%'`,
    );
    expect(orders.rows[0]).toEqual({ contacts: 6, orders: 12 });
  });
});

describe("B05 pas 2: scriptul crm:import", () => {
  let pool: Pool;
  let directory: string;

  beforeAll(async () => {
    pool = await createDatabase("cli");
    directory = await mkdtemp(join(tmpdir(), "crm-import-cli-"));
  }, 60_000);

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
    await dropDatabase(pool, "cli");
  }, 60_000);

  const deps = () => ({ pool, now: () => NOW });

  test("antet greșit: nicio scriere, nici pentru CRM-ul cu antet corect", async () => {
    const broken = copyOf(onlineValues);
    broken[0]![COL.quantity] = "Cantitate";
    const folder = await mkdtemp(join(directory, "bad-header-"));
    const csvOf = (values: string[][]) =>
      values.map((row) => row.map((value) => `"${value.replaceAll('"', '""')}"`).join(",")).join("\n");
    await writeFile(join(folder, "skin.csv"), csvOf(skinValues), "utf8");
    await writeFile(join(folder, "online.csv"), csvOf(broken), "utf8");

    const before = await tableCounts(pool);
    for (const crm of ["all", "online"]) {
      const args = ["--crm", crm, "--source", "csv", "--csv", crm === "all" ? folder : join(folder, "online.csv")];
      const error = await runCrmImport(args, deps()).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CrmImportCliError);
      expect((error as Error).message).toContain("poziția 9");
      expect((error as Error).message).toContain("Nu am scris nimic");
    }
    expect(await tableCounts(pool)).toEqual(before);
    expect(before.orders).toBe(0);
  });

  test("argumente greșite sau incomplete", async () => {
    const file = join(directory, "skin-only.csv");
    await writeFile(file, "Data,ID\n", "utf8");
    const cases: Array<[string[], string]> = [
      [[], "--crm"],
      [["--crm", "toate", "--source", "csv", "--csv", "fixtures/crm"], "--crm"],
      [["--crm", "skin"], "--source"],
      [["--crm", "skin", "--source", "ftp"], "--source"],
      [["--crm", "skin", "--source", "csv"], "--csv"],
      [["--crm", "skin", "--source", "sheets", "--csv", "fixtures/crm"], "--csv"],
      [["--crm", "all", "--source", "csv", "--csv", file], "director"],
      [["--crm", "skin", "--source", "csv", "--csv", "fixtures/crm", "--nu-exista"], "Argumente greșite"],
    ];
    for (const [args, fragment] of cases) {
      const error = await runCrmImport(args, deps()).catch((caught: unknown) => caught);
      expect(error, args.join(" ")).toBeInstanceOf(CrmImportCliError);
      expect((error as Error).message, args.join(" ")).toContain(fragment);
    }
    expect((await tableCounts(pool)).orders).toBe(0);
  });

  test("fără cont de serviciu și fără client, `--source sheets` nu citește nimic", async () => {
    await expect(
      runCrmImport(["--crm", "skin", "--source", "sheets", "--dry-run"], deps()),
    ).rejects.toThrow("GOOGLE_SERVICE_ACCOUNT_FILE");
    expect((await tableCounts(pool)).orders).toBe(0);
  });

  test("dry-run cu --report scrie JSON și Markdown, dar nimic în Data Core", async () => {
    const reportDirectory = join(directory, "raport-dry");
    const run = await runCrmImport(
      ["--crm", "all", "--source", "csv", "--csv", "fixtures/crm", "--dry-run", "--report", reportDirectory],
      deps(),
    );
    expect(run.report.dryRun).toBe(true);
    expect(run.report.totals).toMatchObject({ imported: 22, updated: 0, skipped: 0, rejected: 8, errored: 0 });
    expect(await readdir(reportDirectory)).toEqual([
      "crm-import-skin-online-20261115T220000Z-dry-run.json",
      "crm-import-skin-online-20261115T220000Z-dry-run.md",
    ]);
    expect((await tableCounts(pool)).orders).toBe(0);
    const json = await readFile(run.files[0]!, "utf8");
    expect(JSON.parse(json)).toEqual(run.report);
    expectNoPersonalData(json);
    expectNoPersonalData(await readFile(run.files[1]!, "utf8"));
  });

  test("rularea reală pe director, apoi o a doua rulare fără nicio schimbare", async () => {
    const reportDirectory = join(directory, "raport-real");
    const run = await runCrmImport(
      ["--crm", "all", "--source", "csv", "--csv", "fixtures/crm", "--report", reportDirectory],
      deps(),
    );
    expect(run.report.dryRun).toBe(false);
    expect(run.report.totals).toMatchObject({ imported: 22, updated: 0, skipped: 0, rejected: 8, errored: 0 });
    expect(await readdir(reportDirectory)).toEqual([
      "crm-import-skin-online-20261115T220000Z.json",
      "crm-import-skin-online-20261115T220000Z.md",
    ]);
    expect((await tableCounts(pool)).orders).toBe(22);

    const again = await runCrmImport(
      ["--crm", "all", "--source", "csv", "--csv", "fixtures/crm"],
      deps(),
    );
    expect(again.files).toEqual([]);
    expect(again.report.totals).toMatchObject({ imported: 0, updated: 0, skipped: 22, rejected: 8, errored: 0 });
    expect(again.markdown).toContain("Importate: 0");
    expect((await tableCounts(pool)).orders).toBe(22);
  });

  test("un singur CRM dintr-un singur fișier", async () => {
    const run = await runCrmImport(
      ["--crm", "online", "--source", "csv", "--csv", "fixtures/crm/online.csv", "--dry-run"],
      deps(),
    );
    expect(run.report.crms.map((section) => section.crm)).toEqual(["online"]);
    expect(run.results[0]).toMatchObject({ imported: 0, skipped: 4 });
  });

  test("`--source sheets` cu un client fals citește Precomenzi!A:U din ambele foi și nu scrie în Google", async () => {
    const byId = new Map<string, string[][]>([
      [CRM_SPREADSHEETS.skin.spreadsheetId, skinValues],
      [CRM_SPREADSHEETS.online.spreadsheetId, onlineValues],
    ]);
    const requests: Array<{ spreadsheetId: string; range: string; valueRenderOption: string }> = [];
    const sheets: SheetsValuesReader = {
      spreadsheets: {
        values: {
          get: async (params) => {
            requests.push(params);
            return { data: { values: byId.get(params.spreadsheetId) ?? [] } };
          },
        },
      },
    };
    const run = await runCrmImport(["--crm", "all", "--source", "sheets", "--dry-run"], {
      pool,
      sheets,
      now: () => NOW,
    });
    expect(run.report.sourceKind).toBe("sheets");
    expect(run.report.totals).toMatchObject({ imported: 0, skipped: 22, rejected: 8 });
    expect(requests.map((request) => [request.range, request.valueRenderOption])).toEqual([
      ["Precomenzi!A:U", "FORMATTED_VALUE"],
      ["Precomenzi!A:U", "FORMATTED_VALUE"],
    ]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Legarea de comenzile AI existente: `External key` din foaie → comanda din Data Core
 * ---------------------------------------------------------------------------------------------- */

/** Comanda AI fără `source_order_id`: cheia ei în foaie are forma `<source>:<orders.id>`. */
const AI_ORDER_WITHOUT_KEY_ID = "00000000-0000-4000-8000-0000000a1002";

const aiOrderDraft = (conversationId: string): PendingAiOrderDraft => ({
  inboundMessageId: "ai-0001",
  conversationId,
  sourceOrderId: "meta:ai-0001",
  order: {
    externalKey: "meta:ai-0001",
    source: "F",
    customerName: "Client Ai 01",
    phone: "+37360200001",
    address: "Str. Ai 1",
    page: "Skin Look",
    createdAt: new Date("2026-11-10T09:30:00.000Z"),
    operator: "AI",
    totalAmount: 560,
    items: [
      { sku: "SD11111", productName: "Set Test Bundle", quantity: 3, unitPrice: 186.67, offerTotal: 560 },
    ],
  },
});

/**
 * Patru comenzi cum le lasă vânzătorul AI și alte fluxuri: A (cheie `meta:ai-0001`, creată cu funcția reală),
 * B (fără `source_order_id`), două comenzi cu aceeași cheie `meta:amb-1` în surse diferite (ambiguitate).
 * Toate sunt aprobate și scrise în foaie.
 */
async function seedAiOrders(pool: Pool): Promise<{ a: string; b: string }> {
  const conversation = await pool.query<{ id: string }>("INSERT INTO conversations DEFAULT VALUES RETURNING id");
  const conversationId = conversation.rows[0]!.id;
  const client = await pool.connect();
  let a: string;
  try {
    a = await persistPendingAiOrder(client, aiOrderDraft(conversationId));
  } finally {
    client.release();
  }
  await pool.query(
    `INSERT INTO orders
       (id, source, source_order_id, conversation_id, status, customer_name, customer_phone, delivery_address,
        page, currency, channel, created_by_type, created_by_id, occurred_at)
     VALUES ($1, 'F', NULL, $2, 'pending_approval', 'Client Ai 02', '060200002', 'Str. Ai 2',
             'Skin Look', 'MDL', 'meta', 'ai', 'ai-order-approval', '2026-11-11T11:00:00Z')`,
    [AI_ORDER_WITHOUT_KEY_ID, conversationId],
  );
  await pool.query(
    `INSERT INTO order_lines (order_id, sku, product_name, quantity, unit_price, offer_total)
     VALUES ($1, 'SD58031', 'Crema 24K Golden', 1, 320, 320),
            ($1, 'SD80939', 'Crema antirid', 2, 289, 578)`,
    [AI_ORDER_WITHOUT_KEY_ID],
  );
  for (const source of ["F", "shopify"]) {
    const ambiguous = await pool.query<{ id: string }>(
      `INSERT INTO orders
         (source, source_order_id, conversation_id, status, customer_name, customer_phone, delivery_address,
          page, channel, created_by_type, created_by_id, occurred_at)
       VALUES ($1, 'meta:amb-1', $2, 'pending_approval', 'Client Ai 03', '060200003', 'Str. Ai 3',
               'Skin Look', 'meta', 'ai', 'ai-order-approval', '2026-11-12T10:00:00Z')
       RETURNING id`,
      [source, conversationId],
    );
    await pool.query(
      `INSERT INTO order_lines (order_id, sku, product_name, quantity, unit_price)
       VALUES ($1, 'SD46276', 'Crema de fata cu colagen', 1, 269)`,
      [ambiguous.rows[0]!.id],
    );
  }
  await pool.query(`UPDATE orders SET status = 'approved', sheet_status = 'written'`);
  return { a, b: AI_ORDER_WITHOUT_KEY_ID };
}

/** Rândul pe care îl scrie vânzătorul AI în `Precomenzi`, produs de `GoogleSheetsApiClient.appendOrder` real (fără rețea). */
async function rowWrittenByAiSeller(order: ValidOrder): Promise<string[]> {
  let appended: Array<Array<string | number>> | undefined;
  const api = Object.create(GoogleSheetsApiClient.prototype) as GoogleSheetsApiClient;
  Object.defineProperties(api, {
    spreadsheetId: { value: "fals" },
    sheetName: { value: "Precomenzi" },
    sheets: {
      value: {
        spreadsheets: {
          values: {
            get: async () => ({ data: { values: [skinValues[0]] } }),
            append: async (request: { requestBody?: { values?: Array<Array<string | number>> } }) => {
              appended = request.requestBody?.values;
              return { data: { updates: { updatedRange: "Precomenzi!A2:U2" } } };
            },
          },
        },
      },
    },
  });
  await api.appendOrder(order);
  const row = appended?.[0];
  if (row === undefined) throw new Error("writerul nu a produs niciun rând");
  return row.map((value) => String(value));
}

type SkinRowValues = {
  id: string;
  date?: string;
  name: string;
  phone: string;
  address: string;
  product: string;
  sku: string;
  quantity: string;
  price: string;
  suma: string;
  status?: string;
  courier?: string;
  externalKey?: string;
};

/** Un rând Skin cu 21 de coloane, cu `External key` la coloana 19 și `Operator` la 20. */
function skinSheetRow(values: SkinRowValues): string[] {
  const row = Array.from({ length: 21 }, () => "");
  row[COL.date] = values.date ?? "10.11.2026";
  row[COL.id] = values.id;
  row[COL.source] = "F";
  row[COL.name] = values.name;
  row[COL.phone] = values.phone;
  row[COL.address] = values.address;
  row[COL.product] = values.product;
  row[COL.sku] = values.sku;
  row[COL.quantity] = values.quantity;
  row[COL.price] = values.price;
  row[COL.status] = values.status ?? "19. Inregistrat";
  row[COL.courier] = values.courier ?? "";
  row[COL.page] = "Skin";
  row[COL.suma] = values.suma;
  row[EXTERNAL_KEY_COLUMN] = values.externalKey ?? "";
  row[EXTERNAL_KEY_COLUMN + 1] = values.externalKey === undefined ? "" : "AI";
  return row;
}

/** Foaia cu două rânduri AI (A și B), trei chei care nu leagă nimic și un rând fără cheie. */
function sheetWithAiRows(): string[][] {
  const header = skinValues[0]!;
  return [
    header,
    // A: scris de writerul AI, apoi modificat de operator (livrat cu Poșta).
    skinSheetRow({
      id: "S9601", name: "Client Ai 01", phone: "+37360200001", address: "Str. Ai 1",
      product: "Set Test Bundle", sku: "SD11111", quantity: "3", price: "186.67", suma: "560",
      status: "3. Livrat", courier: "Posta", externalKey: "meta:ai-0001",
    }),
    // B: cheia are forma `F:<id comandă>`; liniile apar în foaie în ordine inversă față de baza de date.
    skinSheetRow({
      id: "S9602", date: "11.11.2026", name: "Client Ai 02", phone: "060200002", address: "Str. Ai 2",
      product: "Crema antirid", sku: "SD80939", quantity: "2", price: "289", suma: "578",
      externalKey: `F:${AI_ORDER_WITHOUT_KEY_ID}`,
    }),
    skinSheetRow({
      id: "S9602", date: "11.11.2026", name: "Client Ai 02", phone: "060200002", address: "Str. Ai 2",
      product: "Crema 24K Golden", sku: "SD58031", quantity: "1", price: "320", suma: "320",
      externalKey: `F:${AI_ORDER_WITHOUT_KEY_ID}`,
    }),
    // Cheie necunoscută: comandă nouă + excepție.
    skinSheetRow({
      id: "S9603", date: "12.11.2026", name: "Client Ai 04", phone: "060200004", address: "Str. Ai 4",
      product: "Crema antirid", sku: "SD80939", quantity: "1", price: "289", suma: "289",
      externalKey: "meta:nu-exista",
    }),
    // Fără cheie: import obișnuit, fără excepție.
    skinSheetRow({
      id: "S9604", date: "12.11.2026", name: "Client Ai 05", phone: "060200005", address: "Str. Ai 5",
      product: "Crema antirid", sku: "SD80939", quantity: "1", price: "289", suma: "289",
    }),
    // Aceeași cheie ca A pe alt ID CRM: A e deja legată de S9601.
    skinSheetRow({
      id: "S9605", date: "12.11.2026", name: "Client Ai 06", phone: "060200006", address: "Str. Ai 6",
      product: "Set Test Bundle", sku: "SD11111", quantity: "1", price: "100", suma: "100",
      externalKey: "meta:ai-0001",
    }),
    // Cheie care corespunde la două comenzi (surse diferite): nu se leagă.
    skinSheetRow({
      id: "S9606", date: "12.11.2026", name: "Client Ai 07", phone: "060200007", address: "Str. Ai 7",
      product: "Crema de fata cu colagen", sku: "SD46276", quantity: "1", price: "269", suma: "269",
      externalKey: "meta:amb-1",
    }),
  ];
}

describe("B05 pas 2: legarea de comenzile AI existente (External key)", () => {
  let pool: Pool;
  let ids: { a: string; b: string };
  let first: CrmImportResult;

  beforeAll(async () => {
    pool = await createDatabase("link");
    ids = await seedAiOrders(pool);
  }, 60_000);

  afterAll(async () => {
    await dropDatabase(pool, "link");
  }, 60_000);

  test("rândul scris de writerul AI real are External key la coloana 19 și se citește cum trebuie", async () => {
    const written = await rowWrittenByAiSeller({
      externalKey: "meta:ai-0001",
      source: "F",
      customerName: "Client Ai 01",
      phone: "+37360200001",
      address: "Str. Ai 1",
      page: "Skin Look",
      createdAt: new Date("2026-11-10T09:30:00.000Z"),
      operator: "AI",
      totalAmount: 560,
      items: [{ sku: "SD11111", productName: "Set Test Bundle", quantity: 3, unitPrice: 186.67, offerTotal: 560 }],
    });
    expect(written).toHaveLength(21);
    expect(written[EXTERNAL_KEY_COLUMN]).toBe("meta:ai-0001");
    expect(written[EXTERNAL_KEY_COLUMN + 1]).toBe("AI");
    // Foaia afișează data în formatul coloanei (zz.ll.aaaa); ID-ul îl pune scriptul foii după scriere.
    written[COL.date] = "10.11.2026";
    written[COL.id] = "S9601";

    const parse = skinParse([skinValues[0]!, written]);
    expect(parse.rejections).toEqual([]);
    const [order] = parse.orders;
    expect(order).toMatchObject({
      id: "S9601",
      externalKey: "meta:ai-0001",
      status: "pre_order",
      legacyStatus: "19. Inregistrat",
      channel: "F",
      pageRaw: "Skin",
      page: "Skin Look",
      customerPhone: "+37360200001",
    });
    expect(order?.lines[0]).toMatchObject({ sku: "SD11111", quantity: 3, unitPrice: "186.67", sumaCents: 56000, sourceCode: "F" });
  });

  test("dry-run: spune ce s-ar lega și ce s-ar importa, fără să scrie nimic", async () => {
    const before = await tableCounts(pool);
    expect(before).toMatchObject({ orders: 4, records: 0, audit: 0 });
    const result = await importCrmSheet(pool, skinParse(sheetWithAiRows()), { dryRun: true });
    expect(result).toMatchObject({ dryRun: true, imported: 4, linked: 2, updated: 0, skipped: 0, errored: 0 });
    expect(result.exceptionCounts[CRM_EXCEPTION_CODES.externalKeyUnmatched]).toBe(3);
    expect(await tableCounts(pool)).toEqual(before);
  });

  test("importul real: 2 rânduri se leagă de comenzile AI, 4 comenzi noi, nicio dublură", async () => {
    first = await importCrmSheet(pool, skinParse(sheetWithAiRows()), { dryRun: false });
    expect(first).toMatchObject({ imported: 4, linked: 2, updated: 0, skipped: 0, errored: 0 });
    const outcomes = Object.fromEntries(first.outcomes.map((outcome) => [outcome.id, outcome.action]));
    expect(outcomes).toEqual({
      S9601: "linked",
      S9602: "linked",
      S9603: "imported",
      S9604: "imported",
      S9605: "imported",
      S9606: "imported",
    });
    // 4 comenzi AI + 4 comenzi noi; legăturile (2) nu adaugă comenzi.
    expect(await tableCounts(pool)).toMatchObject({ orders: 8, records: 6 });
    const links = await pool.query(
      `SELECT record.source, record.source_order_id, orders.source AS order_source, orders.source_order_id AS order_source_order_id
       FROM legacy_import_records AS record JOIN orders ON orders.id = record.order_id
       WHERE record.source_order_id IN ('S9601', 'S9602') ORDER BY record.source_order_id`,
    );
    expect(links.rows).toEqual([
      { source: "crm_skin", source_order_id: "S9601", order_source: "F", order_source_order_id: "meta:ai-0001" },
      { source: "crm_skin", source_order_id: "S9602", order_source: "F", order_source_order_id: null },
    ]);
    const crmOrders = await pool.query(`SELECT count(*)::int AS count FROM orders WHERE source = 'crm_skin'`);
    expect(crmOrders.rows[0].count).toBe(4);
  });

  test("comanda AI legată își păstrează identitatea, primește statutul și datele din foaie și rămâne cu `offer_total`", async () => {
    const order = (await pool.query(`SELECT * FROM orders WHERE id = $1`, [ids.a])).rows[0];
    expect(order).toMatchObject({
      source: "F",
      source_order_id: "meta:ai-0001",
      created_by_type: "ai",
      created_by_id: "ai-order-approval",
      conversation_id: expect.any(String),
      status: "handed_to_courier_legacy",
      legacy_status: "3. Livrat",
      courier: "posta_moldovei",
      courier_raw: "Posta",
      page: "Skin Look",
      page_raw: "Skin",
      channel: "F",
      customer_name: "Client Ai 01",
      sheet_status: "written",
    });
    // Data din foaie (10.11.2026) e aceeași cu data comenzii în Europe/Chisinau: ora exactă a comenzii AI rămâne.
    expect(order.occurred_at.toISOString()).toBe("2026-11-10T09:30:00.000Z");
    expect(order.contact_id).not.toBeNull();
    const contact = await pool.query(`SELECT phone_normalized FROM contacts WHERE id = $1`, [order.contact_id]);
    expect(contact.rows[0].phone_normalized).toBe("37360200001");

    // Liniile n-au fost înlocuite: același rând, același `offer_total`; s-au completat numărul liniei și sursa.
    const lines = await pool.query(
      `SELECT line_no, source_code, quantity, unit_price::text AS unit_price, offer_total::text AS offer_total
       FROM order_lines WHERE order_id = $1`,
      [ids.a],
    );
    expect(lines.rows).toEqual([
      { line_no: 1, source_code: "F", quantity: 3, unit_price: "186.67", offer_total: "560.00" },
    ]);
    expect(Number(order.total_amount)).toBe(560);

    // Același istoric de statut: inserarea AI, aprobarea, apoi statutul din foaie.
    const events = await pool.query(
      `SELECT old_status, new_status FROM order_status_events WHERE order_id = $1 ORDER BY id`,
      [ids.a],
    );
    expect(events.rows).toEqual([
      { old_status: null, new_status: "pending_approval" },
      { old_status: "pending_approval", new_status: "approved" },
      { old_status: "approved", new_status: "handed_to_courier_legacy" },
    ]);
  });

  test("comanda AI fără source_order_id se leagă după forma `<source>:<id>` și liniile se potrivesc indiferent de ordine", async () => {
    const order = (await pool.query(`SELECT * FROM orders WHERE id = $1`, [ids.b])).rows[0];
    expect(order).toMatchObject({
      source: "F",
      source_order_id: null,
      created_by_type: "ai",
      status: "pre_order",
      legacy_status: "19. Inregistrat",
    });
    const lines = await pool.query(
      `SELECT line_no, sku, source_code, offer_total::text AS offer_total
       FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
      [ids.b],
    );
    // Ordinea din foaie (Crema antirid, apoi Crema 24K) dă numerele de linie; `offer_total` rămâne.
    expect(lines.rows).toEqual([
      { line_no: 1, sku: "SD80939", source_code: "F", offer_total: "578.00" },
      { line_no: 2, sku: "SD58031", source_code: "F", offer_total: "320.00" },
    ]);
    expect(Number(order.total_amount)).toBe(898);
  });

  test("actualizarea comenzii legate e auditată fără date personale", async () => {
    const audit = await pool.query(
      `SELECT entity_id, action, actor_type, details FROM audit_log ORDER BY entity_id`,
    );
    expect(audit.rows).toHaveLength(2);
    for (const row of audit.rows) {
      expect(row).toMatchObject({ action: "crm_import_update", actor_type: "system" });
      expect(Object.keys(row.details)).toEqual(["fields"]);
    }
    const ofA = audit.rows.find((row) => row.entity_id === ids.a);
    expect([...ofA.details.fields].sort()).toEqual([
      "channel",
      "contact_id",
      "courier",
      "courier_raw",
      "legacy_status",
      "lines",
      "page_raw",
      "status",
    ]);
    expectNoPersonalData(JSON.stringify(audit.rows));
  });

  test("cheie necunoscută, repetată sau ambiguă: comandă nouă și excepția `crm_import_external_key_unmatched`", async () => {
    const result = await pool.query(
      `SELECT orders.source_order_id, orders.source, exceptions.code, exceptions.details
       FROM exceptions JOIN orders ON orders.id = exceptions.order_id
       WHERE exceptions.code = $1 ORDER BY orders.source_order_id`,
      [CRM_EXCEPTION_CODES.externalKeyUnmatched],
    );
    expect(result.rows.map((row) => [row.source_order_id, row.source])).toEqual([
      ["S9603", "crm_skin"],
      ["S9605", "crm_skin"],
      ["S9606", "crm_skin"],
    ]);
    expect(result.rows[0].details).toContain("nu corespunde nicio comandă");
    expect(result.rows[1].details).toContain("deja legată");
    expect(result.rows[2].details).toContain("mai multor comenzi");
    expectNoPersonalData(JSON.stringify(result.rows));
    expect(first.exceptionCounts[CRM_EXCEPTION_CODES.externalKeyUnmatched]).toBe(3);

    // Rândul fără External key (S9604) nu primește nicio excepție de acest fel.
    const plain = await pool.query(
      `SELECT count(*)::int AS count FROM exceptions JOIN orders ON orders.id = exceptions.order_id
       WHERE orders.source_order_id = 'S9604'`,
    );
    expect(plain.rows[0].count).toBe(0);
    // Comenzile AI cu cheie ambiguă nu s-au atins.
    const ambiguous = await pool.query(
      `SELECT status FROM orders WHERE source_order_id = 'meta:amb-1' ORDER BY source`,
    );
    expect(ambiguous.rows).toEqual([{ status: "approved" }, { status: "approved" }]);
  });

  test("a doua rulare: totul sărit, nicio comandă nouă, nicio legătură nouă", async () => {
    const before = await tableCounts(pool);
    const second = await importCrmSheet(pool, skinParse(sheetWithAiRows()), { dryRun: false });
    expect(second).toMatchObject({ imported: 0, linked: 0, updated: 0, skipped: 6, errored: 0 });
    expect(await tableCounts(pool)).toEqual(before);
  });

  test("raportul numără separat comenzile legate și arată diferențe 0", async () => {
    const parse = skinParse(sheetWithAiRows());
    const report = await reportOf(pool, [{ parse, result: first }]);
    const section = report.crms[0]!;
    expect(section.counts).toMatchObject({ imported: 4, linked: 2, updated: 0 });
    expect(report.totals).toMatchObject({ imported: 4, linked: 2 });
    // Comenzile AI legate intră în totalurile din Data Core alături de cele create de import.
    expect(section.months).toEqual([
      {
        month: "2026-11",
        sheet: { orders: 6, rows: 7, sumQtyPrice: 2405.01, sumSuma: 2405 },
        db: { orders: 6, lines: 7, sumQtyPrice: 2405.01, totalAmount: 2405 },
        // `offer_total` al comenzii A păstrează totalul AI (560), deci Σ suma = Σ total_amount.
        diff: { orders: 0, rows: 0, sumQtyPrice: 0, suma: 0 },
      },
    ]);
    expect(section.sumaMismatches.map((item) => item.id)).toEqual(["S9601"]);

    const markdown = renderCrmImportReportMarkdown(report);
    expect(markdown).toContain("Legate de comenzi existente");
    expect(markdown).toContain("legate de comenzi existente: 2");
    expect(markdown).toContain("crm_import_external_key_unmatched");
    expectNoPersonalData(markdown);
    expectNoPersonalData(JSON.stringify(report));
  });

  test("după legare, schimbările din foaie se aplică pe comanda AI fără să-i schimbe identitatea", async () => {
    const edited = sheetWithAiRows();
    // Operatorul anulează comanda A și mărește cantitatea liniei „Crema antirid” din B.
    edited[1]![COL.status] = "4. Anulat";
    edited[2]![COL.quantity] = "3";
    edited[2]![COL.suma] = "867";
    const result = await importCrmSheet(pool, skinParse(edited), { dryRun: false });
    expect(result).toMatchObject({ imported: 0, linked: 0, updated: 2, skipped: 4, errored: 0 });
    const changes = Object.fromEntries(
      result.outcomes.filter((o) => o.action === "updated").map((o) => [o.id, [...o.changedFields].sort()]),
    );
    expect(changes).toEqual({ S9601: ["legacy_status", "status"], S9602: ["lines"] });

    const a = (await pool.query(`SELECT * FROM orders WHERE id = $1`, [ids.a])).rows[0];
    expect(a).toMatchObject({ source: "F", source_order_id: "meta:ai-0001", created_by_type: "ai", status: "cancelled" });
    const events = await pool.query(
      `SELECT new_status FROM order_status_events WHERE order_id = $1 ORDER BY id DESC LIMIT 1`,
      [ids.a],
    );
    expect(events.rows[0].new_status).toBe("cancelled");

    // Conținutul liniilor s-a schimbat: liniile se înlocuiesc și totalul revine la cantitate × preț.
    const b = (await pool.query(`SELECT * FROM orders WHERE id = $1`, [ids.b])).rows[0];
    expect(b).toMatchObject({ source: "F", source_order_id: null, created_by_type: "ai" });
    const lines = await pool.query(
      `SELECT line_no, sku, quantity, offer_total FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
      [ids.b],
    );
    expect(lines.rows).toEqual([
      { line_no: 1, sku: "SD80939", quantity: 3, offer_total: null },
      { line_no: 2, sku: "SD58031", quantity: 1, offer_total: null },
    ]);
    expect(Number(b.total_amount)).toBe(3 * 289 + 320);
  });

  test("integritatea Data Core rămâne curată după legare și actualizări", async () => {
    const integrity = await runDataCoreIntegrity(pool);
    expect(integrity.failures).toEqual([]);
  });

  test("data din foaie diferită de data comenzii AI (limita de zi UTC / Chisinau): comanda se mută la data din foaie", async () => {
    // Comandă plasată la 00:30 pe 11.11 în Chisinau (22:30 UTC pe 10.11); writerul AI scrie data UTC: 10.11.2026.
    const conversation = await pool.query<{ id: string }>("INSERT INTO conversations DEFAULT VALUES RETURNING id");
    const draft = aiOrderDraft(conversation.rows[0]!.id);
    const client = await pool.connect();
    let orderId: string;
    try {
      orderId = await persistPendingAiOrder(client, {
        ...draft,
        inboundMessageId: "ai-0099",
        sourceOrderId: "meta:ai-0099",
        order: { ...draft.order, externalKey: "meta:ai-0099", createdAt: new Date("2026-11-10T22:30:00.000Z") },
      });
    } finally {
      client.release();
    }
    const edited = sheetWithAiRows();
    edited.push(
      skinSheetRow({
        id: "S9607", date: "10.11.2026", name: "Client Ai 01", phone: "+37360200001", address: "Str. Ai 1",
        product: "Set Test Bundle", sku: "SD11111", quantity: "3", price: "186.67", suma: "560",
        externalKey: "meta:ai-0099",
      }),
    );
    // Starea comenzilor A și B din testele de mai sus nu contează aici: se sincronizează cu foaia modificată.
    const result = await importCrmSheet(pool, skinParse(edited), { dryRun: false });
    const linked = result.outcomes.find((outcome) => outcome.id === "S9607");
    expect(linked).toMatchObject({ action: "linked" });
    expect(linked?.changedFields).toContain("occurred_at");
    const order = (await pool.query(`SELECT occurred_at FROM orders WHERE id = $1`, [orderId])).rows[0];
    expect(order.occurred_at.toISOString()).toBe("2026-11-09T22:00:00.000Z");
  });
});

describe("B05 pas 2: legarea de comenzile AI în rulări simultane", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = await createDatabase("linkrace");
    await seedAiOrders(pool);
  }, 60_000);

  afterAll(async () => {
    await dropDatabase(pool, "linkrace");
  }, 60_000);

  test("două rulări în paralel leagă fiecare comandă AI o singură dată, fără erori", async () => {
    const parse = skinParse(sheetWithAiRows());
    const [first, second] = await Promise.all([
      importCrmSheet(pool, parse, { dryRun: false }),
      importCrmSheet(pool, parse, { dryRun: false }),
    ]);
    expect(first.errored + second.errored).toBe(0);
    expect(first.linked + second.linked).toBe(2);
    expect(first.imported + second.imported).toBe(4);
    expect(first.skipped + second.skipped).toBe(6);
    expect(await tableCounts(pool)).toMatchObject({ orders: 8, records: 6 });
    const unmatched = await pool.query(
      `SELECT count(*)::int AS count FROM exceptions WHERE code = $1`,
      [CRM_EXCEPTION_CODES.externalKeyUnmatched],
    );
    expect(unmatched.rows[0].count).toBe(3);
  });

  test("două ID-uri CRM cu aceeași cheie, procesate în paralel, nu leagă aceeași comandă de două ori", async () => {
    const header = skinValues[0]!;
    const rowFor = (id: string, phone: string) =>
      skinSheetRow({
        id, name: "Client Ai 09", phone, address: "Str. Ai 9", product: "Set Test Bundle", sku: "SD11111",
        quantity: "1", price: "100", suma: "100", externalKey: "meta:ai-race",
      });
    const conversation = await pool.query<{ id: string }>("INSERT INTO conversations DEFAULT VALUES RETURNING id");
    const draft = aiOrderDraft(conversation.rows[0]!.id);
    const client = await pool.connect();
    try {
      await persistPendingAiOrder(client, {
        ...draft,
        inboundMessageId: "ai-race",
        sourceOrderId: "meta:ai-race",
        order: { ...draft.order, externalKey: "meta:ai-race" },
      });
    } finally {
      client.release();
    }
    const results = await Promise.all([
      importCrmSheet(pool, skinParse([header, rowFor("S9701", "060200091")]), { dryRun: false }),
      importCrmSheet(pool, skinParse([header, rowFor("S9702", "060200092")]), { dryRun: false }),
    ]);
    expect(results.every((result) => result.errored === 0)).toBe(true);
    expect(results.reduce((sum, result) => sum + result.linked, 0)).toBe(1);
    expect(results.reduce((sum, result) => sum + result.imported, 0)).toBe(1);
    const links = await pool.query(
      `SELECT count(*)::int AS count FROM legacy_import_records
       WHERE order_id = (SELECT id FROM orders WHERE source_order_id = 'meta:ai-race')`,
    );
    expect(links.rows[0].count).toBe(1);
  });
});
