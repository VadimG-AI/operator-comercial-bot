import { describe, expect, test } from "vitest";

import {
  CRM_DEFINITIONS,
  CRM_EXCEPTION_CODES,
  CRM_REJECTION_CODES,
  COL,
  CrmSheetHeaderError,
  buildCrmOrder,
  cleanSku,
  computeFingerprint,
  findHeaderMismatches,
  formatCents,
  mapCrmCourier,
  mapCrmStatus,
  normalizeCell,
  parseCrmSheet,
  parseDecimalCents,
  parseExternalKeyForm,
  parseQuantity,
  parseSheetDate,
  type SheetRow,
} from "../../src/import/crmSheetRows.js";

const SKIN = CRM_DEFINITIONS.skin;
const ONLINE = CRM_DEFINITIONS.online;

const SKIN_HEADER = [
  "Data", "ID", "Sursa", "Nume Prenume", "Tel", "", "Denumire", "", "", "Nr. buc", "Pret",
  "Statut", "Livrat", "Pagina", "Coment", "suma", "STATUT MANAGER", "COMENT", "DATA APEL",
  "External key", "Operator",
];
const ONLINE_HEADER = [
  "Data", "ID", "Sursa", "Nume Prenume", "Tel", "Adresa", "Denumire", "Articol", "Culoare",
  "Nr. buc", "Pret", "Statut", "Livrat", "Pagina", "Coment", "suma", "STATUT MANAGER", "COMENT",
  "DATA APEL",
];

/** Un rând sintetic cu 16 coloane; `overrides` înlocuiește coloanele după poziție. */
function cells(overrides: Partial<Record<keyof typeof COL, string>> = {}): string[] {
  const base: Record<keyof typeof COL, string> = {
    date: "15.11.2026",
    id: "S100",
    source: "F",
    name: "Client Test",
    phone: "060000001",
    address: "Str. Test 1",
    product: "Crema Test",
    sku: "SD1",
    color: "",
    quantity: "1",
    price: "100",
    status: "1. Precomanda",
    courier: "",
    page: "Skin",
    comment: "",
    suma: "100",
  };
  const merged = { ...base, ...overrides };
  return (Object.keys(COL) as Array<keyof typeof COL>)
    .sort((a, b) => COL[a] - COL[b])
    .map((key) => merged[key]);
}

function sheetRow(rowNumber: number, overrides: Partial<Record<keyof typeof COL, string>> = {}): SheetRow {
  return { rowNumber, cells: cells(overrides) };
}

describe("normalizeCell", () => {
  test("replaces NBSP and other unicode spaces, drops zero-width characters, trims", () => {
    expect(normalizeCell("  SD1\u00A0 ")).toBe("SD1");
    expect(normalizeCell("a\u00A0b")).toBe("a b");
    expect(normalizeCell("\uFEFFData\u200B")).toBe("Data");
    expect(normalizeCell(null)).toBe("");
    expect(normalizeCell(undefined)).toBe("");
    expect(normalizeCell(12)).toBe("12");
  });
});

describe("header validation (fail-closed)", () => {
  test("accepts the Skin layout with gaps at 5, 7, 8 and the full Online layout", () => {
    expect(findHeaderMismatches(SKIN_HEADER)).toEqual([]);
    expect(findHeaderMismatches(ONLINE_HEADER)).toEqual([]);
  });

  test("tolerates spaces around the header text but not other text", () => {
    const padded = [...SKIN_HEADER];
    padded[9] = "  Nr. buc\u00A0";
    expect(findHeaderMismatches(padded)).toEqual([]);

    const renamed = [...SKIN_HEADER];
    renamed[9] = "Cantitate";
    expect(findHeaderMismatches(renamed)).toEqual([
      { position: 9, expected: "Nr. buc", found: "Cantitate" },
    ]);
  });

  test("an empty header where a name is required is a mismatch", () => {
    const missing = [...SKIN_HEADER];
    missing[10] = "";
    expect(findHeaderMismatches(missing)).toEqual([
      { position: 10, expected: "Pret", found: "" },
    ]);
  });

  test("a shifted column layout reports every position that moved", () => {
    const shifted = ["Extra", ...SKIN_HEADER];
    const positions = findHeaderMismatches(shifted).map((item) => item.position);
    expect(positions).toEqual(expect.arrayContaining([0, 1, 2, 3, 4, 6]));
  });

  test("an empty sheet has no usable header", () => {
    expect(findHeaderMismatches([])).toHaveLength(13);
    expect(() => parseCrmSheet(SKIN, [])).toThrow(CrmSheetHeaderError);
  });

  test("the case matters: `suma` is lowercase in the sheet", () => {
    const upper = [...SKIN_HEADER];
    upper[15] = "SUMA";
    expect(findHeaderMismatches(upper)).toEqual([
      { position: 15, expected: "suma", found: "SUMA" },
    ]);
  });
});

describe("status mapping", () => {
  const expected: Array<[string, string]> = [
    ["1. Precomanda", "pre_order"],
    ["19. Inregistrat", "pre_order"],
    ["16. In asteptare", "on_hold"],
    ["14. Apel repetat", "on_hold"],
    ["15. Nu a raspuns", "no_answer"],
    ["4. Anulat", "cancelled"],
    ["3. Livrat", "handed_to_courier_legacy"],
    ["5. Refuz", "refused_legacy"],
    ["18. Schimb returnat", "exchange_returned_legacy"],
  ];

  test.each(expected)("%s -> %s", (raw, status) => {
    expect(mapCrmStatus(raw)).toBe(status);
  });

  test("unknown or empty status is null (the order is not imported)", () => {
    expect(mapCrmStatus("99. Necunoscut")).toBeNull();
    expect(mapCrmStatus("")).toBeNull();
    expect(mapCrmStatus("   ")).toBeNull();
    expect(mapCrmStatus("Livrat")).toBeNull();
  });

  test("case and repeated spaces do not matter", () => {
    expect(mapCrmStatus("  3.  LIVRAT\u00A0")).toBe("handed_to_courier_legacy");
  });
});

describe("courier mapping", () => {
  test.each([
    ["Victor", "qcn"],
    ["Posta", "posta_moldovei"],
    ["FAN", "fan_courier"],
    ["EVS", "evs_curier"],
    ["NP adresa", "nova_post"],
    ["NP of", "nova_post"],
  ])("%s -> %s and the raw value is kept", (raw, courier) => {
    expect(mapCrmCourier(raw)).toEqual({ raw, courier, known: true });
  });

  test("empty is null without an exception", () => {
    expect(mapCrmCourier("")).toEqual({ raw: null, courier: null, known: true });
    expect(mapCrmCourier("  ")).toEqual({ raw: null, courier: null, known: true });
  });

  test("anything else is null and flagged as unknown, keeping the raw value", () => {
    expect(mapCrmCourier("Curier X")).toEqual({ raw: "Curier X", courier: null, known: false });
  });
});

describe("cleanSku", () => {
  test("removes NBSP (U+00A0) and trims", () => {
    expect(cleanSku("SD58031\u00A0")).toBe("SD58031");
    expect(cleanSku("\u00A0SD58031 ")).toBe("SD58031");
    expect(cleanSku("SD\u00A058031")).toBe("SD58031");
    expect(cleanSku("C435-1")).toBe("C435-1");
    expect(cleanSku("\u00A0 \u00A0")).toBe("");
    expect(cleanSku("")).toBe("");
  });
});

describe("numbers and dates", () => {
  test("price accepts integers, dot or comma decimals, and grouping spaces", () => {
    expect(parseDecimalCents("320")).toBe(32000);
    expect(parseDecimalCents("186,67")).toBe(18667);
    expect(parseDecimalCents("186.5")).toBe(18650);
    expect(parseDecimalCents("0")).toBe(0);
    expect(parseDecimalCents("1\u00A0076")).toBe(107600);
    expect(parseDecimalCents(" 12,05 ")).toBe(1205);
  });

  test("price rounds to two decimals like numeric(12,2) and never guesses an ambiguous format", () => {
    expect(parseDecimalCents("1,005")).toBe(101);
    expect(parseDecimalCents("1,004")).toBe(100);
    expect(parseDecimalCents("1,234.50")).toBeNull();
    expect(parseDecimalCents("1.234,50")).toBeNull();
    expect(parseDecimalCents("-5")).toBeNull();
    expect(parseDecimalCents("abc")).toBeNull();
    expect(parseDecimalCents("12 lei")).toBeNull();
    expect(parseDecimalCents("")).toBeNull();
    expect(parseDecimalCents("12345678901")).toBeNull();
  });

  test("quantity is a whole number above zero that fits an integer column", () => {
    expect(parseQuantity("2")).toBe(2);
    expect(parseQuantity(" 3 ")).toBe(3);
    expect(parseQuantity("0")).toBeNull();
    expect(parseQuantity("1,5")).toBeNull();
    expect(parseQuantity("-1")).toBeNull();
    expect(parseQuantity("")).toBeNull();
    expect(parseQuantity("2147483648")).toBeNull();
    expect(parseQuantity("2147483647")).toBe(2_147_483_647);
  });

  test("date dd.mm.yyyy must be a real calendar date", () => {
    expect(parseSheetDate("15.11.2026")).toBe("2026-11-15");
    expect(parseSheetDate("3.11.2026")).toBe("2026-11-03");
    expect(parseSheetDate("29.02.2028")).toBe("2028-02-29");
    expect(parseSheetDate("29.02.2026")).toBeNull();
    expect(parseSheetDate("31.02.2026")).toBeNull();
    expect(parseSheetDate("31.04.2026")).toBeNull();
    expect(parseSheetDate("00.11.2026")).toBeNull();
    expect(parseSheetDate("15.13.2026")).toBeNull();
    expect(parseSheetDate("2026-11-15")).toBeNull();
    expect(parseSheetDate("")).toBeNull();
  });

  test("cents format with two decimals", () => {
    expect(formatCents(32000)).toBe("320.00");
    expect(formatCents(18667)).toBe("186.67");
    expect(formatCents(5)).toBe("0.05");
    expect(formatCents(0)).toBe("0.00");
  });
});

describe("fingerprint", () => {
  test("is a stable SHA-256 over columns 0-15 of every row", () => {
    const rows = [sheetRow(2), sheetRow(3, { product: "Alt produs" })];
    const fingerprint = computeFingerprint(rows);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(computeFingerprint([sheetRow(20), sheetRow(21, { product: "Alt produs" })])).toBe(fingerprint);
  });

  test("changes when any of the 16 columns changes", () => {
    const base = computeFingerprint([sheetRow(2)]);
    for (const key of Object.keys(COL) as Array<keyof typeof COL>) {
      const changed = computeFingerprint([sheetRow(2, { [key]: "alta valoare 9" })]);
      expect(changed, `coloana ${key}`).not.toBe(base);
    }
  });

  test("ignores the columns after 15, whitespace padding and NBSP differences", () => {
    const base = computeFingerprint([sheetRow(2)]);
    const withManager: SheetRow = { rowNumber: 2, cells: [...cells(), "manager", "coment", "01.01.2026"] };
    expect(computeFingerprint([withManager])).toBe(base);
    expect(computeFingerprint([sheetRow(2, { name: " Client Test\u00A0" })])).toBe(base);
  });

  test("depends on the row order and the row count", () => {
    const a = sheetRow(2, { product: "A" });
    const b = sheetRow(3, { product: "B" });
    expect(computeFingerprint([a, b])).not.toBe(computeFingerprint([b, a]));
    expect(computeFingerprint([a])).not.toBe(computeFingerprint([a, a]));
  });
});

describe("buildCrmOrder", () => {
  test("maps a one-row order", () => {
    const built = buildCrmOrder(SKIN, "S100", [
      sheetRow(2, { courier: "Victor", status: "4. Anulat", color: "#1" }),
    ]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    const { order } = built;
    expect(order).toMatchObject({
      crm: "skin",
      source: "crm_skin",
      // `orders.page` are valoarea din Data Core; coloana Pagina din foaie (`Skin`) rămâne în `pageRaw`.
      page: "Skin Look",
      id: "S100",
      occurredOn: "2026-11-15",
      month: "2026-11",
      channel: "F",
      pageRaw: "Skin",
      status: "cancelled",
      legacyStatus: "4. Anulat",
      courier: "qcn",
      courierRaw: "Victor",
      customerName: "Client Test",
      customerPhone: "060000001",
      deliveryAddress: "Str. Test 1",
      externalKey: null,
      rowNumbers: [2],
      exceptions: [],
    });
    expect(order.lines).toEqual([
      {
        lineNo: 1,
        rowNumber: 2,
        productName: "Crema Test",
        sku: "SD1",
        variant: "#1",
        sourceCode: "F",
        quantity: 1,
        unitPrice: "100.00",
        unitPriceCents: 10000,
        sumaCents: 10000,
      },
    ]);
  });

  test("the page comes from the CRM, not from the Pagina column", () => {
    const built = buildCrmOrder(ONLINE, "D5", [sheetRow(2, { id: "D5", page: "Site" })]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.page).toBe("Online");
    expect(built.order.source).toBe("crm_online");
    expect(built.order.pageRaw).toBe("Site");
  });

  test("a three-row order keeps line order, takes page_raw from the first non-empty row and the channel from the first row", () => {
    const built = buildCrmOrder(SKIN, "S100", [
      sheetRow(10, { source: "F", page: "", product: "A", quantity: "1", price: "269", suma: "269" }),
      sheetRow(11, { source: "O", page: "Skin", product: "B", quantity: "2", price: "289", suma: "578" }),
      sheetRow(12, { source: "O", page: "Skin", product: "C", quantity: "1", price: "269", suma: "269" }),
    ]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.lines.map((line) => [line.lineNo, line.rowNumber, line.productName])).toEqual([
      [1, 10, "A"],
      [2, 11, "B"],
      [3, 12, "C"],
    ]);
    expect(built.order.channel).toBe("F");
    expect(built.order.pageRaw).toBe("Skin");
    expect(built.order.rowNumbers).toEqual([10, 11, 12]);
  });

  test("an empty Sursa becomes `nespecificat`; empty Culoare becomes a null variant", () => {
    const built = buildCrmOrder(SKIN, "S100", [sheetRow(2, { source: "  ", color: " " })]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.channel).toBe("nespecificat");
    expect(built.order.lines[0]?.variant).toBeNull();
  });

  test("an SKU with NBSP is cleaned and raises no exception", () => {
    const built = buildCrmOrder(SKIN, "S100", [sheetRow(2, { sku: "SD58031\u00A0" })]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.lines[0]?.sku).toBe("SD58031");
    expect(built.order.exceptions).toEqual([]);
  });

  test("an empty SKU becomes FARA-SKU with an exception that names the rows, not values", () => {
    const built = buildCrmOrder(SKIN, "S100", [
      sheetRow(2),
      sheetRow(3, { sku: "\u00A0 " }),
    ]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.lines.map((line) => line.sku)).toEqual(["SD1", "FARA-SKU"]);
    expect(built.order.exceptions).toEqual([
      {
        code: CRM_EXCEPTION_CODES.skuMissing,
        details: expect.stringContaining("3"),
      },
    ]);
  });

  test("price with a decimal comma", () => {
    const built = buildCrmOrder(SKIN, "S100", [sheetRow(2, { price: "186,67", quantity: "3", suma: "560" })]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.lines[0]).toMatchObject({ unitPrice: "186.67", unitPriceCents: 18667, quantity: 3, sumaCents: 56000 });
  });

  test("mixed statuses: the order keeps the first row's status and raises crm_import_status_mixed", () => {
    const built = buildCrmOrder(SKIN, "S100", [
      sheetRow(2, { status: "3. Livrat" }),
      sheetRow(3, { status: "4. Anulat" }),
    ]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.status).toBe("handed_to_courier_legacy");
    expect(built.order.legacyStatus).toBe("3. Livrat");
    expect(built.order.exceptions.map((item) => item.code)).toEqual([CRM_EXCEPTION_CODES.statusMixed]);
  });

  test("the same status written differently on another row is not a mix", () => {
    const built = buildCrmOrder(SKIN, "S100", [
      sheetRow(2, { status: "3. Livrat" }),
      sheetRow(3, { status: "3. livrat " }),
    ]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.exceptions).toEqual([]);
  });

  test("an unknown courier keeps the raw value and raises an exception", () => {
    const built = buildCrmOrder(SKIN, "S100", [sheetRow(2, { courier: "Curier X" })]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.courier).toBeNull();
    expect(built.order.courierRaw).toBe("Curier X");
    expect(built.order.exceptions.map((item) => item.code)).toEqual([CRM_EXCEPTION_CODES.courierUnknown]);
  });

  test("the courier and the customer fields come from the first non-empty row", () => {
    const built = buildCrmOrder(SKIN, "S100", [
      sheetRow(2, { courier: "", name: "", phone: "", address: "" }),
      sheetRow(3, { courier: "FAN", name: "Client Doi", phone: "060000002", address: "Str. Doi" }),
    ]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order).toMatchObject({
      courier: "fan_courier",
      courierRaw: "FAN",
      customerName: "Client Doi",
      customerPhone: "060000002",
      deliveryAddress: "Str. Doi",
    });
  });

  test("empty customer fields stay null", () => {
    const built = buildCrmOrder(SKIN, "S100", [sheetRow(2, { name: "", phone: "", address: "" })]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order).toMatchObject({ customerName: null, customerPhone: null, deliveryAddress: null });
  });

  test("the raw evidence keeps every normalized cell except the phone", () => {
    const built = buildCrmOrder(SKIN, "S100", [sheetRow(2, { name: " Client Test\u00A0" })]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.raw.crm).toBe("skin");
    expect(built.order.raw.rows).toHaveLength(1);
    const raw = built.order.raw.rows[0]!;
    expect(raw.row).toBe(2);
    expect(raw.cells).toHaveLength(16);
    expect(raw.cells[COL.phone]).toBeNull();
    expect(raw.cells[COL.name]).toBe("Client Test");
    expect(JSON.stringify(built.order.raw)).not.toContain("060000001");
  });

  test.each([
    ["D100", SKIN],
    ["S100", ONLINE],
    ["s100", SKIN],
    ["S", SKIN],
    ["X100", SKIN],
    ["S 100", SKIN],
  ])("the ID %s is rejected in the CRM that does not own it", (id, crm) => {
    const built = buildCrmOrder(crm, id, [sheetRow(2, { id })]);
    expect(built).toEqual({
      kind: "rejected",
      rejection: { id, codes: [CRM_REJECTION_CODES.idPrefix], rowNumbers: [2], month: "2026-11" },
    });
  });

  const rejectionCases: Array<[string, Partial<Record<keyof typeof COL, string>>, string]> = [
    ["an invalid date", { date: "31.02.2026" }, CRM_REJECTION_CODES.date],
    ["an unknown status", { status: "99. Necunoscut" }, CRM_REJECTION_CODES.statusUnknown],
    ["an empty status", { status: "" }, CRM_REJECTION_CODES.statusUnknown],
    ["quantity 0", { quantity: "0" }, CRM_REJECTION_CODES.quantity],
    ["a decimal quantity", { quantity: "1,5" }, CRM_REJECTION_CODES.quantity],
    ["a text price", { price: "abc" }, CRM_REJECTION_CODES.price],
    ["a negative price", { price: "-1" }, CRM_REJECTION_CODES.price],
    ["an empty price", { price: "" }, CRM_REJECTION_CODES.price],
  ];

  test.each(rejectionCases)("%s on the first row rejects the whole order", (_label, overrides, code) => {
    const built = buildCrmOrder(SKIN, "S100", [sheetRow(2, overrides), sheetRow(3)]);
    expect(built).toMatchObject({ kind: "rejected", rejection: { id: "S100", codes: [code], rowNumbers: [2, 3] } });
  });

  test("the status and the date are taken from the first row only", () => {
    const status = buildCrmOrder(SKIN, "S100", [sheetRow(2, { status: "" }), sheetRow(3)]);
    expect(status).toMatchObject({ kind: "rejected", rejection: { codes: [CRM_REJECTION_CODES.statusUnknown] } });
    const date = buildCrmOrder(SKIN, "S100", [sheetRow(2, { date: "" }), sheetRow(3)]);
    expect(date).toMatchObject({ kind: "rejected", rejection: { codes: [CRM_REJECTION_CODES.date], month: null } });
    const later = buildCrmOrder(SKIN, "S100", [sheetRow(2), sheetRow(3, { date: "99.99.2026" })]);
    expect(later.kind).toBe("order");
  });

  test("a bad quantity or price on a later row rejects the order and all reasons are listed once", () => {
    const built = buildCrmOrder(SKIN, "S100", [
      sheetRow(2, { quantity: "0", price: "abc" }),
      sheetRow(3, { quantity: "x", price: "y" }),
    ]);
    expect(built).toMatchObject({
      kind: "rejected",
      rejection: {
        id: "S100",
        codes: [CRM_REJECTION_CODES.quantity, CRM_REJECTION_CODES.price],
        rowNumbers: [2, 3],
      },
    });
  });
});

describe("parseCrmSheet", () => {
  test("groups rows by ID in the order of first appearance and numbers sheet rows from 1", () => {
    const parse = parseCrmSheet(SKIN, [
      SKIN_HEADER,
      cells({ id: "S1" }),
      cells({ id: "S2" }),
      cells({ id: "S1", product: "Al doilea" }),
    ]);
    expect(parse.orders.map((order) => [order.id, order.rowNumbers])).toEqual([
      ["S1", [2, 4]],
      ["S2", [3]],
    ]);
    expect(parse.sourceIds).toEqual(["S1", "S2"]);
    expect(parse.dataRows).toBe(3);
  });

  test("rows with content but no ID are listed by row number; blank rows are ignored", () => {
    const parse = parseCrmSheet(SKIN, [
      SKIN_HEADER,
      cells({ id: "S1" }),
      cells({ id: "" }),
      [],
      Array.from({ length: 21 }, () => ""),
      ["", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "doar manager"],
      cells({ id: "  " }),
    ]);
    expect(parse.rowsWithoutId).toEqual([3, 7]);
    expect(parse.blankRows).toBe(3);
    expect(parse.dataRows).toBe(3);
    expect(parse.orders).toHaveLength(1);
  });

  test("rejected orders still count as present in the sheet", () => {
    const parse = parseCrmSheet(SKIN, [
      SKIN_HEADER,
      cells({ id: "S1" }),
      cells({ id: "S2", status: "99. Necunoscut" }),
      cells({ id: "D3" }),
    ]);
    expect(parse.orders.map((order) => order.id)).toEqual(["S1"]);
    expect(parse.rejections.map((rejection) => rejection.id)).toEqual(["S2", "D3"]);
    expect(parse.sourceIds).toEqual(["S1", "S2", "D3"]);
  });

  test("a wrong header throws before anything is read, naming the positions", () => {
    const wrong = [...SKIN_HEADER];
    wrong[11] = "Status";
    let caught: unknown;
    try {
      parseCrmSheet(SKIN, [wrong, cells()]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CrmSheetHeaderError);
    expect((caught as CrmSheetHeaderError).mismatches).toEqual([
      { position: 11, expected: "Statut", found: "Status" },
    ]);
    expect((caught as Error).message).toContain("Nu am scris nimic");
  });

  test("short rows (trailing empty cells dropped by the API) and numeric cells are read", () => {
    const parse = parseCrmSheet(ONLINE, [
      ONLINE_HEADER,
      ["15.11.2026", "D1", "F", "Client Test", "060000001", "Str. Test", "Crema", "SD1", "", 2, 150, "1. Precomanda"],
    ]);
    expect(parse.orders).toHaveLength(1);
    expect(parse.orders[0]?.lines[0]).toMatchObject({ quantity: 2, unitPrice: "150.00", sumaCents: null });
    expect(parse.orders[0]?.pageRaw).toBeNull();
  });
});

/** Un rând cu `External key` la coloana 19 (după cele 16 coloane de date și coloanele manager/apel). */
function rowWithExternalKey(
  rowNumber: number,
  externalKey: string,
  overrides: Partial<Record<keyof typeof COL, string>> = {},
): SheetRow {
  return { rowNumber, cells: [...cells(overrides), "", "", "", externalKey] };
}

describe("pagina din Data Core (orders.page)", () => {
  test("Skin se importă ca `Skin Look`, Online ca `Online`", () => {
    expect(CRM_DEFINITIONS.skin.page).toBe("Skin Look");
    expect(CRM_DEFINITIONS.online.page).toBe("Online");
  });
});

describe("sursa pe linie (order_lines.source_code)", () => {
  test("fiecare linie păstrează Sursa rândului ei; goală înseamnă null", () => {
    const built = buildCrmOrder(SKIN, "S100", [
      sheetRow(2, { source: "F" }),
      sheetRow(3, { source: "O" }),
      sheetRow(4, { source: "  " }),
    ]);
    expect(built.kind).toBe("order");
    if (built.kind !== "order") return;
    expect(built.order.lines.map((line) => line.sourceCode)).toEqual(["F", "O", null]);
    // Canalul comenzii rămâne Sursa primului rând.
    expect(built.order.channel).toBe("F");
  });
});

describe("External key (legătura cu comenzile AI)", () => {
  test("se citește din coloana 19, de pe primul rând nenul, și nu intră în amprentă", () => {
    const withKey = buildCrmOrder(SKIN, "S100", [
      rowWithExternalKey(2, "", {}),
      rowWithExternalKey(3, " meta:abc ", { product: "B" }),
      rowWithExternalKey(4, "meta:altul", { product: "C" }),
    ]);
    const without = buildCrmOrder(SKIN, "S100", [
      sheetRow(2),
      sheetRow(3, { product: "B" }),
      sheetRow(4, { product: "C" }),
    ]);
    expect(withKey.kind).toBe("order");
    expect(without.kind).toBe("order");
    if (withKey.kind !== "order" || without.kind !== "order") return;
    expect(withKey.order.externalKey).toBe("meta:abc");
    expect(without.order.externalKey).toBeNull();
    expect(withKey.order.fingerprint).toBe(without.order.fingerprint);
    expect(JSON.stringify(withKey.order.raw)).not.toContain("meta:abc");
  });

  test("parseCrmSheet citește coloana 19 din foaia Skin; foaia Online (19 coloane) nu are cheie", () => {
    const skinRow = [...cells({ id: "S1" }), "", "", "", "meta:msg-1", "AI"];
    const skin = parseCrmSheet(SKIN, [SKIN_HEADER, skinRow]);
    expect(skin.orders[0]?.externalKey).toBe("meta:msg-1");
    const online = parseCrmSheet(ONLINE, [ONLINE_HEADER, cells({ id: "D1" })]);
    expect(online.orders[0]?.externalKey).toBeNull();
  });

  test("un rând care are doar External key, fără nimic în cele 16 coloane, e rând gol", () => {
    const onlyKey = [...Array.from({ length: 16 }, () => ""), "", "", "", "meta:msg-1"];
    const parse = parseCrmSheet(SKIN, [SKIN_HEADER, onlyKey]);
    expect(parse.blankRows).toBe(1);
    expect(parse.rowsWithoutId).toEqual([]);
    expect(parse.orders).toEqual([]);
  });

  test("parseExternalKeyForm recunoaște forma `<source>:<id comandă>` scrisă când comanda nu are source_order_id", () => {
    const id = "0b9d6f2a-3c4e-4f10-9a77-5d2c1e8b7a64";
    expect(parseExternalKeyForm(`F:${id}`)).toEqual({ source: "F", orderId: id });
    expect(parseExternalKeyForm(`F:${id.toUpperCase()}`)).toEqual({ source: "F", orderId: id });
    expect(parseExternalKeyForm(`shopify:eu:${id}`)).toEqual({ source: "shopify:eu", orderId: id });
  });

  test("parseExternalKeyForm nu ia drept formă cheile obișnuite", () => {
    expect(parseExternalKeyForm("meta:2f8c1d3e")).toBeNull();
    expect(parseExternalKeyForm("meta:0b9d6f2a-3c4e-4f10-9a77-5d2c1e8b7a6")).toBeNull();
    expect(parseExternalKeyForm("0b9d6f2a-3c4e-4f10-9a77-5d2c1e8b7a64")).toBeNull();
    expect(parseExternalKeyForm("")).toBeNull();
  });
});
