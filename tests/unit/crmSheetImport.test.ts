import { describe, expect, test } from "vitest";

import { planLines, type LineSnapshot } from "../../src/import/crmSheetImport.js";
import {
  CRM_DEFINITIONS,
  buildCrmOrder,
  type CrmOrder,
  type SheetRow,
} from "../../src/import/crmSheetRows.js";

/** Un rând sintetic cu cele 16 coloane de date; coloanele nespecificate rămân goale. */
function row(
  rowNumber: number,
  values: { source: string; product: string; sku: string; quantity: string; price: string; color?: string },
): SheetRow {
  const cells = Array.from({ length: 16 }, () => "");
  cells[0] = "15.11.2026";
  cells[1] = "S100";
  cells[2] = values.source;
  cells[3] = "Client Test";
  cells[4] = "060000001";
  cells[6] = values.product;
  cells[7] = values.sku;
  cells[8] = values.color ?? "";
  cells[9] = values.quantity;
  cells[10] = values.price;
  cells[11] = "19. Inregistrat";
  cells[15] = "0";
  return { rowNumber, cells };
}

function orderOf(rows: SheetRow[]): CrmOrder {
  const built = buildCrmOrder(CRM_DEFINITIONS.skin, "S100", rows);
  if (built.kind !== "order") throw new Error("comanda de test trebuie să fie acceptată");
  return built.order;
}

function stored(
  id: string,
  overrides: Partial<LineSnapshot> & Pick<LineSnapshot, "sku" | "product_name" | "quantity" | "unit_price">,
): LineSnapshot {
  return { id, line_no: null, variant: null, source_code: null, ...overrides };
}

const BUNDLE = { source: "F", product: "Set Test", sku: "SD1", quantity: "3", price: "186.67" };
const SINGLE = { source: "O", product: "Crema", sku: "SD2", quantity: "1", price: "269" };

describe("planLines: ce se întâmplă cu liniile unei comenzi existente", () => {
  test("liniile deja numerotate și cu sursa la locul lor rămân neatinse", () => {
    const order = orderOf([row(2, BUNDLE), row(3, SINGLE)]);
    const before = [
      stored("a", { line_no: 1, source_code: "F", sku: "SD1", product_name: "Set Test", quantity: 3, unit_price: "186.67" }),
      stored("b", { line_no: 2, source_code: "O", sku: "SD2", product_name: "Crema", quantity: 1, unit_price: "269.00" }),
    ];
    expect(planLines(before, order)).toEqual({ kind: "same" });
  });

  test("liniile scrise de vânzătorul AI (fără număr de linie și fără sursă) se completează pe loc, nu se înlocuiesc", () => {
    const order = orderOf([row(2, BUNDLE), row(3, SINGLE)]);
    const before = [
      stored("a", { sku: "SD1", product_name: "Set Test", quantity: 3, unit_price: "186.67" }),
      stored("b", { sku: "SD2", product_name: "Crema", quantity: 1, unit_price: "269.00" }),
    ];
    expect(planLines(before, order)).toEqual({
      kind: "metadata",
      assignments: [
        { id: "a", lineNo: 1, sourceCode: "F" },
        { id: "b", lineNo: 2, sourceCode: "O" },
      ],
    });
  });

  test("ordinea din foaie nu contează: fiecare linie se potrivește cu cea identică din Data Core", () => {
    const order = orderOf([row(2, SINGLE), row(3, BUNDLE)]);
    const before = [
      stored("a", { sku: "SD1", product_name: "Set Test", quantity: 3, unit_price: "186.67" }),
      stored("b", { sku: "SD2", product_name: "Crema", quantity: 1, unit_price: "269.00" }),
    ];
    expect(planLines(before, order)).toEqual({
      kind: "metadata",
      assignments: [
        { id: "b", lineNo: 1, sourceCode: "O" },
        { id: "a", lineNo: 2, sourceCode: "F" },
      ],
    });
  });

  test("o schimbare de sursă la o linie identică se face pe loc", () => {
    const order = orderOf([row(2, { ...BUNDLE, source: "L" })]);
    const before = [
      stored("a", { line_no: 1, source_code: "F", sku: "SD1", product_name: "Set Test", quantity: 3, unit_price: "186.67" }),
    ];
    expect(planLines(before, order)).toEqual({
      kind: "metadata",
      assignments: [{ id: "a", lineNo: 1, sourceCode: "L" }],
    });
  });

  test.each([
    ["alt SKU", { sku: "SD9" }],
    ["alt nume", { product_name: "Alt nume" }],
    ["altă cantitate", { quantity: 4 }],
    ["alt preț", { unit_price: "186.68" }],
    ["altă variantă", { variant: "#2" }],
  ])("%s: liniile se înlocuiesc", (_label, change) => {
    const order = orderOf([row(2, BUNDLE)]);
    const before = [
      stored("a", { line_no: 1, source_code: "F", sku: "SD1", product_name: "Set Test", quantity: 3, unit_price: "186.67", ...change }),
    ];
    expect(planLines(before, order)).toEqual({ kind: "replace" });
  });

  test("număr diferit de linii: se înlocuiesc", () => {
    const order = orderOf([row(2, BUNDLE), row(3, SINGLE)]);
    const one = [stored("a", { line_no: 1, source_code: "F", sku: "SD1", product_name: "Set Test", quantity: 3, unit_price: "186.67" })];
    expect(planLines(one, order)).toEqual({ kind: "replace" });
    expect(planLines([], order)).toEqual({ kind: "replace" });
  });

  test("două linii identice se potrivesc una la una", () => {
    const order = orderOf([row(2, SINGLE), row(3, SINGLE)]);
    const before = [
      stored("a", { line_no: 1, source_code: "O", sku: "SD2", product_name: "Crema", quantity: 1, unit_price: "269.00" }),
      stored("b", { line_no: 2, source_code: "O", sku: "SD2", product_name: "Crema", quantity: 1, unit_price: "269.00" }),
    ];
    expect(planLines(before, order)).toEqual({ kind: "same" });
    const three = [...before, stored("c", { sku: "SD2", product_name: "Crema", quantity: 1, unit_price: "269.00" })];
    expect(planLines(three, order)).toEqual({ kind: "replace" });
  });
});
