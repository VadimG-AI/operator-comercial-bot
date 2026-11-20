import { describe, expect, test } from "vitest";

import {
  CRM_FORM_REQUIRED_HEADERS,
  buildCrmFormSheetRows,
  createCrmSheetWriter,
  createCrmSheetWriterFromConfig,
  formatSheetDate,
  missingCrmFormHeaders,
  type CrmFormSheetOrder,
} from "../../src/crm/crmSheetWriter.js";
import { normalizeSheetHeaders } from "../../src/orders/googleSheetsClient.js";
import {
  ONLINE_HEADERS_READY,
  ONLINE_HEADERS_TODAY,
  SKIN_HEADERS,
  crmDataRow,
  createFakeSheets,
  preparedFormulaRows,
  preparedSkinRows,
  type FakeCell,
} from "../helpers/fakeCrmSheets.js";

const SKIN_ID = "skin-sheet";
const ONLINE_ID = "online-sheet";
const KEY = "crm_form:0f8fad5b-d9cb-469f-a165-70867728950e";

function fixture(
  options: {
    online?: string[];
    skinRows?: FakeCell[][];
    onlineRows?: FakeCell[][];
    skinGridRows?: number;
  } = {},
) {
  const fake = createFakeSheets([
    {
      spreadsheetId: SKIN_ID,
      headers: SKIN_HEADERS,
      rows: options.skinRows ?? [],
      ...(options.skinGridRows === undefined ? {} : { gridRows: options.skinGridRows }),
    },
    { spreadsheetId: ONLINE_ID, headers: options.online ?? ONLINE_HEADERS_READY, rows: options.onlineRows ?? [] },
  ]);
  const writer = createCrmSheetWriter({
    spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID },
    sheets: fake.api,
  });
  return { fake, writer };
}

const line = (sku: string, name: string, quantity: number, unitPrice: number, lineTotal: number) => ({
  productName: name,
  sku,
  variant: null,
  quantity,
  unitPrice,
  lineTotal,
});

const order = (overrides: Partial<CrmFormSheetOrder> = {}): CrmFormSheetOrder => ({
  page: "Skin Look",
  externalKey: KEY,
  occurredAt: new Date("2026-11-16T10:00:00.000Z"),
  source: "F",
  customerName: "Client Test",
  phone: "37369123456",
  address: "Str. Test 1, Chișinău",
  courierRaw: "NP adresa",
  comment: "sună după 18",
  operator: "Manager",
  lines: [line("SD40985", "Crema Avocado", 3, 196.67, 590)],
  ...overrides,
});

const threeLines = [
  line("SD40985", "Crema Avocado", 2, 235, 470),
  line("SD80939", "Crema dragon", 1, 289, 289),
  line("ONE-1", "Produs cu o singură ofertă", 1, 100, 100),
];

/** Rândul cerut de writer, ca obiect după antetul normalizat (coloanele netrimise apar ca „”). */
function requestedByHeader(headers: string[], cells: Array<string | number | undefined>): Record<string, string | number> {
  const normalized = normalizeSheetHeaders(headers);
  return Object.fromEntries(normalized.map((header, index) => [header, cells[index] ?? ""]));
}

/** Formulele din G și P ale rândurilor (pentru a compara rânduri pregătite fără funcțiile de afișare). */
const formulasOf = (rows: FakeCell[][]) =>
  rows.map((row) => [(row[6] as { formula: string }).formula, (row[15] as { formula: string }).formula]);

const SKIN_RANGES = (row: number) => [`'Precomenzi'!A${row}:P${row}`, `'Precomenzi'!T${row}:U${row}`];
const FORMULA_RANGES = (row: number) => [`'Precomenzi'!A${row}:O${row}`, `'Precomenzi'!T${row}:U${row}`];

describe("rândul scris în foaia CRM", () => {
  test("Skin Look: fiecare coloană primește valoarea ei, cu curierul și pagina brute din foi", async () => {
    const { fake, writer } = fixture();

    const receipt = await writer.appendOrder("Skin Look", order());

    expect(receipt).toEqual({ rowNumbers: [2] });
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]?.spreadsheetId).toBe(SKIN_ID);
    const requested = fake.requestedRow(SKIN_ID, 2);
    expect(requestedByHeader(SKIN_HEADERS, requested)).toMatchObject({
      data: "2026-11-16",
      id: "",
      sursa: "F",
      nume_prenume: "Client Test",
      tel: "37369123456",
      adresa: "Str. Test 1, Chișinău",
      denumire: "Crema Avocado",
      articol: "SD40985",
      culoare: "",
      nr_buc: 3,
      pret: 196.67,
      statut: "1. Precomanda",
      livrat: "NP adresa",
      pagina: "Skin",
      coment: "sună după 18",
      suma: 590,
      external_key: KEY,
      operator: "Manager",
    });
    // Foaia a interpretat valorile (USER_ENTERED): data devine dată, cifrele devin numere.
    expect(fake.sheet(SKIN_ID).rows[0]?.[0]).toBe("16.11.2026");
    expect(fake.sheet(SKIN_ID).rows[0]?.[9]).toBe(3);
  });

  test("numai A..O, `suma`, `External key` și `Operator` se trimit: coloanele managerului nu se ating", async () => {
    const { fake, writer } = fixture();
    await writer.appendOrder("Skin Look", order());

    const requested = fake.requestedRow(SKIN_ID, 2);
    // STATUT MANAGER, COMENT și DATA APEL (Q, R, S) nu apar în cerere.
    for (const index of [16, 17, 18]) expect(requested[index], `coloana ${index}`).toBeUndefined();
    for (const index of [0, 1, 14, 15, 19, 20]) expect(requested[index], `coloana ${index}`).not.toBeUndefined();
    expect(fake.writes[0]?.data.map((entry) => entry.range)).toEqual(SKIN_RANGES(2));
  });

  test("Online: pagina e `Online`; fiecare curier din listă ajunge neschimbat în `Livrat`", async () => {
    const { fake, writer } = fixture();
    const couriers = ["NP adresa", "NP of", "Posta", "Victor"];
    for (const courier of couriers) {
      await writer.appendOrder("Online", order({ page: "Online", courierRaw: courier, externalKey: `crm_form:${courier}` }));
    }
    const rows = couriers.map((_, index) =>
      requestedByHeader(ONLINE_HEADERS_READY, fake.requestedRow(ONLINE_ID, index + 2)),
    );
    expect(rows.map((row) => row.livrat)).toEqual(couriers);
    expect(new Set(rows.map((row) => row.pagina))).toEqual(new Set(["Online"]));
    expect(rows.every((row) => row.statut === "1. Precomanda")).toBe(true);
    expect(fake.writes.every((write) => write.spreadsheetId === ONLINE_ID)).toBe(true);
    expect(fake.sheet(SKIN_ID).rows).toEqual([]);
  });

  test("suma liniei e totalul exact al ofertei: 3 bucăți la 590 rămân 590, nu 590,01", async () => {
    const { fake, writer } = fixture();
    await writer.appendOrder("Skin Look", order());
    const written = requestedByHeader(SKIN_HEADERS, fake.requestedRow(SKIN_ID, 2));
    expect(written.pret).toBe(196.67);
    expect(written.suma).toBe(590);
  });

  test("textul care ar deveni formulă se neutralizează, telefonul și numerele rămân neschimbate", async () => {
    const { fake, writer } = fixture();
    await writer.appendOrder(
      "Skin Look",
      order({
        customerName: "=IMPORTDATA(\"http://exemplu.test\")",
        address: "+ceva",
        comment: "@mention",
        phone: "37369123456",
      }),
    );
    const written = requestedByHeader(SKIN_HEADERS, fake.requestedRow(SKIN_ID, 2));
    expect(written.nume_prenume).toBe("'=IMPORTDATA(\"http://exemplu.test\")");
    expect(written.adresa).toBe("'+ceva");
    expect(written.coment).toBe("'@mention");
    expect(written.tel).toBe("37369123456");
    expect(written.nr_buc).toBe(3);
  });

  test("coloana `Culoare` se completează numai dacă foaia o are; coloanele necunoscute rămân goale", () => {
    const withColor = ["Data", "ID", "Sursa", "Nume Prenume", "Tel", "Adresa", "Denumire", "Articol", "Culoare", "Nr. buc", "Pret", "Statut", "Livrat", "Pagina", "Coment", "suma", "External key", "Operator", "Altceva"];
    const headers = normalizeSheetHeaders(withColor);
    const rows = buildCrmFormSheetRows(headers, order({ lines: [{ ...line("S", "P", 1, 10, 10), variant: "Rose" }] }));
    expect(requestedByHeader(withColor, rows[0]!)).toMatchObject({ culoare: "Rose", altceva: "" });

    const withoutColor = withColor.filter((header) => header !== "Culoare");
    expect(missingCrmFormHeaders(normalizeSheetHeaders(withoutColor))).toEqual([]);
    expect(buildCrmFormSheetRows(normalizeSheetHeaders(withoutColor), order())[0]).toHaveLength(withoutColor.length);
  });
});

describe("locul rândului în foaie: după A..O, nu după P", () => {
  test("(a) 45 de rânduri pregătite cu formulă în P sub date: rândul ajunge imediat după date, iar P păstrează formula", async () => {
    const { fake, writer } = fixture({
      onlineRows: [crmDataRow("D1"), crmDataRow("D2"), crmDataRow("D3"), ...preparedFormulaRows(5, 45)],
    });

    const receipt = await writer.appendOrder("Online", order({ page: "Online" }));

    // Datele ocupă rândurile 2–4; primul rând liber în A..O e 5, chiar dacă P are formulă până la rândul 49.
    expect(receipt).toEqual({ rowNumbers: [5] });
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]?.data.map((entry) => entry.range)).toEqual(FORMULA_RANGES(5));
    expect(fake.requestedRow(ONLINE_ID, 5)[15]).toBeUndefined();
    const rows = fake.sheet(ONLINE_ID).rows;
    expect(rows[3]?.[3]).toBe("Client Test");
    expect(rows[3]?.[15]).toEqual({ formula: "=J5*K5" });
    expect(rows[3]?.[19]).toBe(KEY);
    // Restul zonei pregătite (rândurile 6–49) rămâne neatins.
    expect(rows).toHaveLength(48);
    expect(rows.slice(4)).toEqual(preparedFormulaRows(6, 44));

    // Citirile: antetul, A..O (nu A..U) pentru rândul liber, A..U cu formulele rândului ales, apoi `External key`.
    expect(fake.calls.filter((call) => call.method === "get").map((call) => [call.range, call.render])).toEqual([
      ["'Precomenzi'!1:1", undefined],
      ["'Precomenzi'!A:O", undefined],
      ["'Precomenzi'!A5:U5", "FORMULA"],
      ["'Precomenzi'!T5:T5", undefined],
    ]);

    // Următoarea comandă, cu două linii, ia rândurile 6 și 7 și lasă formulele lor.
    const next = await writer.appendOrder(
      "Online",
      order({ page: "Online", externalKey: "crm_form:alta", lines: threeLines.slice(0, 2) }),
    );
    expect(next).toEqual({ rowNumbers: [6, 7] });
    expect(fake.writes[1]?.data.map((entry) => entry.range)).toEqual([...FORMULA_RANGES(6), ...FORMULA_RANGES(7)]);
    expect(fake.sheet(ONLINE_ID).rows[4]?.[15]).toEqual({ formula: "=J6*K6" });
    expect(fake.sheet(ONLINE_ID).rows[5]?.[15]).toEqual({ formula: "=J7*K7" });
    expect(fake.sheet(ONLINE_ID).rows.slice(6)).toEqual(preparedFormulaRows(8, 42));
  });

  test("(b) foaie fără formulă în P (Skin): P primește suma", async () => {
    const { fake, writer } = fixture({ skinRows: [crmDataRow("S1"), crmDataRow("S2")] });

    const receipt = await writer.appendOrder("Skin Look", order());

    expect(receipt).toEqual({ rowNumbers: [4] });
    expect(fake.writes[0]?.data.map((entry) => entry.range)).toEqual(SKIN_RANGES(4));
    expect(fake.requestedRow(SKIN_ID, 4)[15]).toBe(590);
    expect(fake.sheet(SKIN_ID).rows[2]?.[15]).toBe(590);
    // Citirea formulelor se face și aici (fără nicio formulă, se scriu toate celulele).
    expect(fake.calls.some((call) => call.render === "FORMULA" && call.range === "'Precomenzi'!A4:U4")).toBe(true);
  });

  test("(c) comandă pe 3 rânduri: 3 rânduri consecutive; formula se lasă numai unde există", async () => {
    // Doar rândurile 5 și 6 sunt pregătite; al treilea rând al comenzii ajunge pe rândul 7, fără formulă.
    const { fake, writer } = fixture({
      onlineRows: [crmDataRow("D1"), crmDataRow("D2"), crmDataRow("D3"), ...preparedFormulaRows(5, 2)],
    });

    const receipt = await writer.appendOrder("Online", order({ page: "Online", lines: threeLines }));

    expect(receipt).toEqual({ rowNumbers: [5, 6, 7] });
    expect(fake.writes[0]?.data.map((entry) => entry.range)).toEqual([
      ...FORMULA_RANGES(5),
      ...FORMULA_RANGES(6),
      ...SKIN_RANGES(7),
    ]);
    const rows = fake.sheet(ONLINE_ID).rows;
    expect(rows[3]?.[15]).toEqual({ formula: "=J5*K5" });
    expect(rows[4]?.[15]).toEqual({ formula: "=J6*K6" });
    expect(rows[5]?.[15]).toBe(100);
    expect(rows.slice(3, 6).map((row) => [row[6], row[19]])).toEqual([
      ["Crema Avocado", KEY],
      ["Crema dragon", KEY],
      ["Produs cu o singură ofertă", KEY],
    ]);
    expect(fake.rowsWithKey(ONLINE_ID, KEY)).toEqual([5, 6, 7]);
  });

  test("(c) aceeași comandă pe Skin: rândurile urmează imediat după ultimul rând cu date", async () => {
    const { fake, writer } = fixture({ skinRows: [crmDataRow("S1")] });
    expect(await writer.appendOrder("Skin Look", order({ lines: threeLines }))).toEqual({ rowNumbers: [3, 4, 5] });
    expect(fake.rowsWithKey(SKIN_ID, KEY)).toEqual([3, 4, 5]);
  });

  test("(f) rând pregătit cu formulă în G (Denumire) și în P (suma), ca în CRM Skin: se scriu A..F, H..O, T..U; G și P păstrează formulele", async () => {
    const prices = { SD40985: "Crema Avocado (din Pret)", SD80939: "Crema dragon (din Pret)" };
    const { fake, writer } = fixture({
      skinRows: [crmDataRow("S1"), crmDataRow("S2"), crmDataRow("S3"), ...preparedSkinRows(5, 45, prices)],
    });

    const receipt = await writer.appendOrder("Skin Look", order());

    expect(receipt).toEqual({ rowNumbers: [5] });
    expect(fake.writes[0]?.data.map((entry) => entry.range)).toEqual([
      "'Precomenzi'!A5:F5",
      "'Precomenzi'!H5:O5",
      "'Precomenzi'!T5:U5",
    ]);
    const requested = fake.requestedRow(SKIN_ID, 5);
    expect(requested[6]).toBeUndefined();
    expect(requested[15]).toBeUndefined();
    expect(requested[7]).toBe("SD40985"); // Articol: din el formula din G calculează denumirea
    const row = fake.sheet(SKIN_ID).rows[3]!;
    expect(row[6]).toMatchObject({ formula: "=IFERROR(VLOOKUP(H5;Pret!$B$2:$C$1585;2;0))" });
    expect(row[15]).toMatchObject({ formula: '=IF(J5="";"";J5*K5)' });
    expect(row[7]).toBe("SD40985");
    expect(row[19]).toBe(KEY);
    // G a calculat denumirea din Articol; restul zonei pregătite e neatins.
    expect(fake.snapshot(SKIN_ID)[4]?.[6]).toBe("Crema Avocado (din Pret)");
    expect(formulasOf(fake.sheet(SKIN_ID).rows.slice(4))).toEqual(formulasOf(preparedSkinRows(6, 44, prices)));
    // Citirea formulelor acoperă toate coloanele scrise, nu numai P.
    expect(fake.calls.some((call) => call.render === "FORMULA" && call.range === "'Precomenzi'!A5:U5")).toBe(true);

    // O comandă cu două linii: rândurile 6 și 7, fiecare cu G și P lăsate.
    const next = await writer.appendOrder(
      "Skin Look",
      order({ externalKey: "crm_form:alta", lines: threeLines.slice(0, 2) }),
    );
    expect(next).toEqual({ rowNumbers: [6, 7] });
    expect(fake.writes[1]?.data.map((entry) => entry.range)).toEqual([
      "'Precomenzi'!A6:F6",
      "'Precomenzi'!H6:O6",
      "'Precomenzi'!T6:U6",
      "'Precomenzi'!A7:F7",
      "'Precomenzi'!H7:O7",
      "'Precomenzi'!T7:U7",
    ]);
    expect(fake.snapshot(SKIN_ID)[5]?.[6]).toBe("Crema Avocado (din Pret)");
    expect(fake.snapshot(SKIN_ID)[6]?.[6]).toBe("Crema dragon (din Pret)");
    expect(fake.sheet(SKIN_ID).rows[4]?.[6]).toMatchObject({ formula: "=IFERROR(VLOOKUP(H6;Pret!$B$2:$C$1585;2;0))" });
    expect(fake.sheet(SKIN_ID).rows[5]?.[15]).toMatchObject({ formula: '=IF(J7="";"";J7*K7)' });
  });

  test("(f) formulele se păstrează oricare ar fi coloana: și G fără P, și P fără G, și un rând fără formule în aceeași comandă", async () => {
    const onlyDenumire = Array.from({ length: 16 }, () => "") as FakeCell[];
    onlyDenumire[6] = { formula: "=IFERROR(VLOOKUP(H5;Pret!$B$2:$C$1585;2;0))" };
    const onlySuma = Array.from({ length: 16 }, () => "") as FakeCell[];
    onlySuma[15] = { formula: '=IF(J6="";"";J6*K6)' };
    // Rândul 7 nu e pregătit: nicio formulă.
    const { fake, writer } = fixture({
      skinRows: [crmDataRow("S1"), crmDataRow("S2"), crmDataRow("S3"), onlyDenumire, onlySuma],
    });

    const receipt = await writer.appendOrder("Skin Look", order({ lines: threeLines }));

    expect(receipt).toEqual({ rowNumbers: [5, 6, 7] });
    expect(fake.writes[0]?.data.map((entry) => entry.range)).toEqual([
      "'Precomenzi'!A5:F5", "'Precomenzi'!H5:P5", "'Precomenzi'!T5:U5", // G are formulă, P nu
      "'Precomenzi'!A6:O6", "'Precomenzi'!T6:U6", // P are formulă, G nu
      "'Precomenzi'!A7:P7", "'Precomenzi'!T7:U7", // nicio formulă
    ]);
    const rows = fake.sheet(SKIN_ID).rows;
    expect(rows[3]?.[6]).toMatchObject({ formula: "=IFERROR(VLOOKUP(H5;Pret!$B$2:$C$1585;2;0))" });
    expect(rows[3]?.[15]).toBe(470);
    expect(rows[4]?.[6]).toBe("Crema dragon");
    expect(rows[4]?.[15]).toMatchObject({ formula: '=IF(J6="";"";J6*K6)' });
    expect(rows[5]?.[6]).toBe("Produs cu o singură ofertă");
    expect(rows[5]?.[15]).toBe(100);
  });

  test("(g) formula din G lipsește (CRM Online: formule numai în P): G primește denumirea", async () => {
    const { fake, writer } = fixture({
      onlineRows: [crmDataRow("D1"), crmDataRow("D2"), crmDataRow("D3"), ...preparedFormulaRows(5, 45)],
    });

    expect(await writer.appendOrder("Online", order({ page: "Online" }))).toEqual({ rowNumbers: [5] });

    // G (Denumire) intră în intervalul A..O; numai P rămâne cu formulă.
    expect(fake.writes[0]?.data.map((entry) => entry.range)).toEqual(FORMULA_RANGES(5));
    expect(fake.requestedRow(ONLINE_ID, 5)[6]).toBe("Crema Avocado");
    expect(fake.sheet(ONLINE_ID).rows[3]?.[6]).toBe("Crema Avocado");
    expect(fake.sheet(ONLINE_ID).rows[3]?.[15]).toEqual({ formula: "=J5*K5" });
  });

  test("(h) o formulă în `Operator` sau în alt loc din rândul-țintă nu se suprascrie", async () => {
    const prepared = Array.from({ length: 21 }, () => "") as FakeCell[];
    prepared[20] = { formula: '=IF(D5="";"";"Formular")' }; // Operator
    prepared[11] = { formula: '=IF(D5="";"";"1. Precomanda")' }; // Statut
    const { fake, writer } = fixture({ skinRows: [crmDataRow("S1"), crmDataRow("S2"), crmDataRow("S3"), prepared] });

    expect(await writer.appendOrder("Skin Look", order())).toEqual({ rowNumbers: [5] });

    // Statut (L) și Operator (U) rămân cu formulă; External key (T) se scrie și se confirmă.
    expect(fake.writes[0]?.data.map((entry) => entry.range)).toEqual([
      "'Precomenzi'!A5:K5",
      "'Precomenzi'!M5:P5",
      "'Precomenzi'!T5:T5",
    ]);
    const row = fake.sheet(SKIN_ID).rows[3]!;
    expect(row[11]).toMatchObject({ formula: '=IF(D5="";"";"1. Precomanda")' });
    expect(row[20]).toMatchObject({ formula: '=IF(D5="";"";"Formular")' });
    expect(row[19]).toBe(KEY);
  });

  test("(i) formulă chiar în `External key`: nu se suprascrie, iar comanda nu poate fi confirmată pe rând: conflict", async () => {
    const prepared = Array.from({ length: 21 }, () => "") as FakeCell[];
    prepared[19] = { formula: '=""' };
    const { fake, writer } = fixture({ skinRows: [crmDataRow("S1"), prepared] });

    await expect(writer.appendOrder("Skin Look", order())).rejects.toThrow("sheet_write_conflict:3");

    expect(fake.sheet(SKIN_ID).rows[1]?.[19]).toEqual({ formula: '=""' });
    expect(fake.writes[0]?.data.map((entry) => entry.range)).toEqual(["'Precomenzi'!A3:P3", "'Precomenzi'!U3:U3"]);
    expect(fake.writes).toHaveLength(1);
  });

  test("(e) rândurile cu text numai în coloane de după O nu se socotesc ocupate", async () => {
    const orphanKey = Array.from({ length: 21 }, () => "") as FakeCell[];
    orphanKey[19] = "crm_form:orfan"; // doar `External key`
    const managerNote = Array.from({ length: 21 }, () => "") as FakeCell[];
    managerNote[16] = "notă manager"; // doar `STATUT MANAGER`
    const { fake, writer } = fixture({ skinRows: [crmDataRow("S1"), crmDataRow("S2"), orphanKey, managerNote] });

    const receipt = await writer.appendOrder("Skin Look", order());

    // Rândul 4 (doar T) și rândul 5 (doar Q) nu au nimic în A..O: primul rând liber e 4.
    expect(receipt).toEqual({ rowNumbers: [4] });
    const rows = fake.sheet(SKIN_ID).rows;
    expect(rows[2]?.[19]).toBe(KEY);
    expect(rows[2]?.[3]).toBe("Client Test");
    // Coloanele managerului de pe rândurile următoare rămân neatinse.
    expect(rows[3]?.[16]).toBe("notă manager");
    expect(rows[3]?.[3]).toBe("");
  });

  test("un rând cu o singură celulă completată în A..O (de ex. `Coment`) e ocupat; golurile dintre rânduri nu se umplu", async () => {
    const onlyComment = Array.from({ length: 21 }, () => "") as FakeCell[];
    onlyComment[14] = "doar un comentariu";
    const gap = Array.from({ length: 21 }, () => "") as FakeCell[];
    const { fake, writer } = fixture({ skinRows: [crmDataRow("S1"), gap, crmDataRow("S2"), onlyComment] });

    expect(await writer.appendOrder("Skin Look", order())).toEqual({ rowNumbers: [6] });
    // Rândul gol 3 rămâne gol.
    expect(fake.sheet(SKIN_ID).rows[1]?.every((cell) => cell === "")).toBe(true);
  });

  test("foaia are numai antetul: primul rând liber e 2", async () => {
    const { writer } = fixture();
    expect(await writer.appendOrder("Skin Look", order())).toEqual({ rowNumbers: [2] });
  });
});

describe("conflicte de scriere", () => {
  /** Un alt cont scrie în același rând, imediat după scrierea noastră: rândul ne e înlocuit cu al lui. */
  function overwriteRowAfterWrite(fake: ReturnType<typeof fixture>["fake"], spreadsheetId: string, rowNumbers: number[]) {
    fake.hooks.afterWrite = () => {
      for (const rowNumber of rowNumbers) {
        const row = crmDataRow("S777", "Alt Client") as FakeCell[];
        row[19] = "alt:cheie";
        fake.sheet(spreadsheetId).rows[rowNumber - 2] = row;
      }
      fake.hooks.afterWrite = undefined;
    };
  }

  test("(d) altcineva a scris în același rând: nu se suprascrie a doua oară, eroare `sheet_write_conflict`; reîncercarea scrie o singură dată", async () => {
    const { fake, writer } = fixture();
    overwriteRowAfterWrite(fake, SKIN_ID, [2]);

    await expect(writer.appendOrder("Skin Look", order())).rejects.toThrow("sheet_write_conflict:2");

    // O singură scriere; rândul celuilalt a rămas cum l-a lăsat el.
    expect(fake.writes).toHaveLength(1);
    expect(fake.sheet(SKIN_ID).rows[0]?.[19]).toBe("alt:cheie");
    expect(fake.sheet(SKIN_ID).rows[0]?.[3]).toBe("Alt Client");
    expect(fake.rowsWithKey(SKIN_ID, KEY)).toEqual([]);

    // Reîncercarea: cheia nu mai există în foaie, deci comanda se scrie pe următorul rând liber, o singură dată.
    expect(await writer.findByExternalKey("Skin Look", KEY)).toBeNull();
    expect(await writer.appendOrder("Skin Look", order())).toEqual({ rowNumbers: [3] });
    expect(fake.rowsWithKey(SKIN_ID, KEY)).toEqual([3]);
    expect(fake.sheet(SKIN_ID).rows[0]?.[3]).toBe("Alt Client");
  });

  test("conflict pe un singur rând dintr-o comandă cu 3 rânduri: se raportează rândul străin", async () => {
    const { fake, writer } = fixture();
    overwriteRowAfterWrite(fake, SKIN_ID, [3]);

    await expect(writer.appendOrder("Skin Look", order({ lines: threeLines }))).rejects.toThrow("sheet_write_conflict:3");

    // Cele două rânduri rămase ale comenzii sunt în foaie; reîncercarea le recunoaște după cheie.
    expect(await writer.findByExternalKey("Skin Look", KEY)).toEqual({ rowNumbers: [2, 4] });
  });

  test("recitirea nu vede cheia, deși rândurile există: conflict raportat, iar `findByExternalKey` le regăsește fără dublură", async () => {
    const { fake, writer } = fixture();
    fake.hooks.overrideGet = (params) => (/!T\d+:T\d+$/.test(params.range) ? [] : undefined);

    await expect(writer.appendOrder("Skin Look", order())).rejects.toThrow("sheet_write_conflict:2");

    fake.hooks.overrideGet = undefined;
    expect(await writer.findByExternalKey("Skin Look", KEY)).toEqual({ rowNumbers: [2] });
    expect(fake.writes).toHaveLength(1);
  });

  test("cheia comenzii e confirmată pe fiecare rând scris", async () => {
    const { fake, writer } = fixture();
    await writer.appendOrder("Skin Look", order({ lines: threeLines }));
    const confirm = fake.calls.filter((call) => call.method === "get").at(-1);
    expect(confirm?.range).toBe("'Precomenzi'!T2:T4");
  });
});

describe("grila foii", () => {
  test("rândul ales e dincolo de grilă: foaia se mărește exact cu cât lipsește și scrierea se reia o dată", async () => {
    // Antet + 3 rânduri de date umplu toată grila (4 rânduri); comanda cu 3 linii are nevoie de rândurile 5–7.
    const { fake, writer } = fixture({
      skinRows: [crmDataRow("S1"), crmDataRow("S2"), crmDataRow("S3")],
      skinGridRows: 4,
    });

    const receipt = await writer.appendOrder("Skin Look", order({ lines: threeLines }));

    expect(receipt).toEqual({ rowNumbers: [5, 6, 7] });
    expect(fake.sheet(SKIN_ID).gridRows).toBe(7);
    expect(fake.calls.filter((call) => call.method === "meta")).toHaveLength(1);
    const grow = fake.calls.filter((call) => call.method === "grow");
    expect(grow).toHaveLength(1);
    expect(JSON.parse(grow[0]!.range)).toEqual([{ appendDimension: { sheetId: 0, dimension: "ROWS", length: 3 } }]);
    // Prima încercare de scriere a eșuat înainte să atingă ceva; a doua a scris totul.
    expect(fake.writeCalls()).toHaveLength(2);
    expect(fake.writes).toHaveLength(1);
    expect(fake.rowsWithKey(SKIN_ID, KEY)).toEqual([5, 6, 7]);
  });

  test("rânduri pregătite în grilă sau loc de ajuns: nicio mărire", async () => {
    const { fake, writer } = fixture({ skinRows: [crmDataRow("S1")], skinGridRows: 10 });
    await writer.appendOrder("Skin Look", order());
    expect(fake.calls.filter((call) => call.method === "meta" || call.method === "grow")).toEqual([]);
    expect(fake.sheet(SKIN_ID).gridRows).toBe(10);
  });

  test("o eroare care nu e de grilă nu declanșează mărirea", async () => {
    const { fake, writer } = fixture({ skinGridRows: 4 });
    fake.failures.write = 1;
    await expect(writer.appendOrder("Skin Look", order())).rejects.toMatchObject({ code: 503 });
    expect(fake.calls.filter((call) => call.method === "meta" || call.method === "grow")).toEqual([]);
  });
});

describe("scrieri concurente în aceeași foaie", () => {
  test("două comenzi salvate deodată iau rânduri diferite, fără conflict", async () => {
    const { fake, writer } = fixture();
    const other = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: fake.api });

    const [first, second] = await Promise.all([
      writer.appendOrder("Skin Look", order({ externalKey: "crm_form:prima" })),
      other.appendOrder("Skin Look", order({ externalKey: "crm_form:a-doua", lines: threeLines })),
    ]);

    expect([first.rowNumbers, second.rowNumbers]).toEqual([[2], [3, 4, 5]]);
    expect(fake.rowsWithKey(SKIN_ID, "crm_form:prima")).toEqual([2]);
    expect(fake.rowsWithKey(SKIN_ID, "crm_form:a-doua")).toEqual([3, 4, 5]);
  });

  test("o scriere eșuată nu blochează coada", async () => {
    const { fake, writer } = fixture();
    fake.failures.write = 1;
    const results = await Promise.allSettled([
      writer.appendOrder("Skin Look", order({ externalKey: "crm_form:eșuează" })),
      writer.appendOrder("Skin Look", order({ externalKey: "crm_form:reușește" })),
    ]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
    expect(fake.rowsWithKey(SKIN_ID, "crm_form:reușește")).toEqual([2]);
  });
});

describe("antetele cerute", () => {
  test("CRM-ul Online de azi nu are `External key` și `Operator`: nu se scrie nimic", async () => {
    const { fake, writer } = fixture({ online: ONLINE_HEADERS_TODAY });

    await expect(writer.appendOrder("Online", order({ page: "Online" }))).rejects.toThrow(
      "sheet_missing_headers:external_key,operator",
    );

    expect(fake.writeCalls()).toEqual([]);
    expect(fake.sheet(ONLINE_ID).rows).toEqual([]);
  });

  test("lipsa oricărei coloane cerute oprește scrierea, cu lista coloanelor lipsă", async () => {
    // „Coment” nu intră aici: fără primul `Coment`, al doilea (`COMENT`, al managerului) ar deveni `coment`.
    for (const header of ["Livrat", "Sursa", "suma", "Statut", "Pagina", "Operator", "External key"]) {
      // Coloana se redenumește (nu se scoate), ca numărul de coloane și pozițiile antetelor goale să rămână.
      const headers = SKIN_HEADERS.map((value) => (value === header ? "Altceva" : value));
      const fake = createFakeSheets([{ spreadsheetId: SKIN_ID, headers, rows: [] }]);
      const writer = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: fake.api });
      const name = header.toLowerCase().replace(/\s+/g, "_");
      await expect(writer.appendOrder("Skin Look", order()), header).rejects.toThrow(
        new RegExp(`^sheet_missing_headers:(?:[a-z_]+,)*${name}(?:,[a-z_]+)*$`),
      );
      expect(fake.writeCalls(), header).toEqual([]);
      expect(fake.sheet(SKIN_ID).rows, header).toEqual([]);
    }
  });

  test("o foaie fără antet nu primește nimic", async () => {
    const fake = createFakeSheets([{ spreadsheetId: SKIN_ID, headers: [], rows: [] }]);
    const writer = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: fake.api });
    await expect(writer.appendOrder("Skin Look", order())).rejects.toThrow(/^sheet_missing_headers:data,sursa,/);
    expect(fake.writeCalls()).toEqual([]);
  });

  test("căutarea după cheie verifică aceleași antete: fără ele nu caută nimic", async () => {
    const { fake, writer } = fixture({ online: ONLINE_HEADERS_TODAY });
    await expect(writer.findByExternalKey("Online", "crm_form:x")).rejects.toThrow(
      "sheet_missing_headers:external_key,operator",
    );
    expect(fake.calls.map((call) => call.range)).toEqual(["'Precomenzi'!1:1"]);
  });

  test("lista cerută cuprinde exact coloanele scrise de formular, fără `culoare`", () => {
    expect([...CRM_FORM_REQUIRED_HEADERS]).not.toContain("culoare");
    expect(missingCrmFormHeaders(normalizeSheetHeaders(SKIN_HEADERS))).toEqual([]);
    expect(missingCrmFormHeaders(normalizeSheetHeaders(ONLINE_HEADERS_READY))).toEqual([]);
    expect(missingCrmFormHeaders(normalizeSheetHeaders(ONLINE_HEADERS_TODAY))).toEqual(["external_key", "operator"]);
  });
});

describe("configurarea foilor", () => {
  test("o pagină fără ID de foaie sau fără client Google nu e configurată și nu se scrie în ea", async () => {
    const { fake } = fixture();
    const onlySkin = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: fake.api });
    expect(onlySkin.isConfigured("Skin Look")).toBe(true);
    expect(onlySkin.isConfigured("Online")).toBe(false);
    await expect(onlySkin.appendOrder("Online", order({ page: "Online" }))).rejects.toThrow("sheet_not_configured:Online");
    await expect(onlySkin.findByExternalKey("Online", "k")).rejects.toThrow("sheet_not_configured:Online");

    const noClient = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: undefined });
    expect(noClient.isConfigured("Skin Look")).toBe(false);
    expect(noClient.isConfigured("Online")).toBe(false);

    const emptyId = createCrmSheetWriter({ spreadsheetIds: { "Skin Look": "" }, sheets: fake.api });
    expect(emptyId.isConfigured("Skin Look")).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  test("writerul din configurație: fără ID-uri sau fără cont de serviciu nicio pagină nu e configurată", () => {
    expect(createCrmSheetWriterFromConfig({}).isConfigured("Skin Look")).toBe(false);
    expect(createCrmSheetWriterFromConfig({ crmSkinSheetId: "abc" }).isConfigured("Skin Look")).toBe(false);
    expect(
      createCrmSheetWriterFromConfig({ googleServiceAccountFile: "nu-exista.json" }).isConfigured("Skin Look"),
    ).toBe(false);
  });
});

describe("căutarea după External key", () => {
  test("găsește toate rândurile unei chei și întoarce null pentru una necunoscută", async () => {
    const { writer } = fixture();
    await writer.appendOrder("Skin Look", order({ lines: [line("SD40985", "A", 1, 270, 270), line("SD80939", "B", 1, 289, 289)] }));
    await writer.appendOrder("Skin Look", order({ externalKey: "crm_form:alta" }));

    expect(await writer.findByExternalKey("Skin Look", KEY)).toEqual({ rowNumbers: [2, 3] });
    expect(await writer.findByExternalKey("Skin Look", "crm_form:alta")).toEqual({ rowNumbers: [4] });
    expect(await writer.findByExternalKey("Skin Look", "crm_form:necunoscut")).toBeNull();
  });

  test("o eroare a foii iese ca atare și nu lasă rânduri", async () => {
    const { fake, writer } = fixture();
    fake.failures.write = 1;
    await expect(writer.appendOrder("Skin Look", order())).rejects.toMatchObject({ code: 503 });
    expect(fake.sheet(SKIN_ID).rows).toEqual([]);
  });

  test("o eroare la citire oprește scrierea înainte de orice cerere de scriere", async () => {
    const { fake, writer } = fixture();
    // Prima citire e antetul, a doua e A..O: dacă pică a doua, nu s-a scris nimic.
    const realGet = fake.api.spreadsheets.values.get;
    let reads = 0;
    fake.api.spreadsheets.values.get = async (params) => {
      reads += 1;
      if (reads === 2) throw Object.assign(new Error("Backend Error"), { code: 500 });
      return realGet(params);
    };
    await expect(writer.appendOrder("Skin Look", order())).rejects.toMatchObject({ code: 500 });
    expect(fake.writeCalls()).toEqual([]);
  });
});

describe("data din foaie", () => {
  test("se ia în fusul Chișinăului: după miezul nopții de acolo e ziua următoare, nu cea din UTC", () => {
    // Iarna Chișinăul e UTC+2, vara UTC+3.
    expect(formatSheetDate(new Date("2026-11-15T23:30:00.000Z"))).toBe("2026-11-16");
    expect(formatSheetDate(new Date("2026-11-15T21:59:00.000Z"))).toBe("2026-11-15");
    expect(formatSheetDate(new Date("2026-07-01T21:30:00.000Z"))).toBe("2026-07-02");
    expect(formatSheetDate(new Date("2026-07-01T20:59:00.000Z"))).toBe("2026-07-01");
  });
});
