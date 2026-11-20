import { describe, expect, test } from "vitest";

import { describeSheetError } from "../../src/crm/crmFormSheetSync.js";
import {
  CRM_COURIER_CHOICES,
  CRM_ORDER_SOURCES,
  MAX_ORDER_LINES,
} from "../../src/crm/crmFormConstants.js";
import {
  MAX_UNIT_PRICE_CENTS,
  creatablePages,
  defaultLinePricing,
  deriveFormOrderId,
  describeSheetState,
  parseCrmFormOrderInput,
  resolveLinePricing,
  type CatalogOffer,
} from "../../src/crm/orderCreation.js";
import { CRM_ROLES, type CrmRole } from "../../src/crm/permissions.js";

const KEY = "0f8fad5b-d9cb-469f-a165-70867728950e";

const valid = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: KEY,
  phone: "069123456",
  name: "Client Test",
  address: "Str. Test 1, Chișinău",
  courier: "Victor",
  source: "F",
  comment: "",
  lines: [{ sku: "SD40985", quantity: 1 }],
  ...overrides,
});

function errorsOf(body: unknown): Array<{ field: string; message: string }> {
  const parsed = parseCrmFormOrderInput(body);
  if (parsed.ok) throw new Error("cererea trebuia respinsă");
  return parsed.errors;
}

function fieldsOf(body: unknown): string[] {
  return errorsOf(body).map((error) => error.field);
}

describe("validarea cererii din formular", () => {
  test("o cerere completă trece, cu telefonul normalizat și textele curățate", () => {
    const parsed = parseCrmFormOrderInput(
      valid({
        phone: " +373 69 123 456 ",
        name: "  \u200BIon\u00A0\u00A0Popescu\n",
        address: "Str.   Test\t1",
        comment: "  sună după ora 18  ",
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        idempotencyKey: KEY,
        phone: "37369123456",
        name: "Ion Popescu",
        address: "Str. Test 1",
        courier: "Victor",
        source: "F",
        comment: "sună după ora 18",
        lines: [{ sku: "SD40985", quantity: 1, priceCents: null, priceReason: null }],
      },
    });
  });

  test("telefonul moldovenesc se normalizează în toate formele acceptate și restul se respinge", () => {
    for (const phone of ["069123456", "+37369123456", "0037369123456", "37369123456", "69123456", "069-123-456", "(069) 123 456"]) {
      const parsed = parseCrmFormOrderInput(valid({ phone }));
      expect(parsed.ok && parsed.value.phone, phone).toBe("37369123456");
    }
    for (const phone of ["", "   ", "123", "abc", "0691234567", "+40712345678", 69123456, null, undefined]) {
      expect(fieldsOf(valid({ phone })), String(phone)).toContain("phone");
    }
  });

  test("numele și adresa nu pot fi goale, nici formate doar din spații sau caractere invizibile", () => {
    for (const blank of ["", "   ", "\u200B\u200B", "\u00A0\n\t", null, undefined, 5]) {
      expect(fieldsOf(valid({ name: blank })), `nume ${String(blank)}`).toContain("name");
      expect(fieldsOf(valid({ address: blank })), `adresă ${String(blank)}`).toContain("address");
    }
    expect(fieldsOf(valid({ name: "N".repeat(201) }))).toContain("name");
    expect(fieldsOf(valid({ address: "A".repeat(501) }))).toContain("address");
  });

  test("curierul și sursa trebuie să fie din liste; fiecare valoare din listă trece", () => {
    for (const courier of CRM_COURIER_CHOICES) {
      expect(parseCrmFormOrderInput(valid({ courier })).ok, courier).toBe(true);
    }
    for (const { code } of CRM_ORDER_SOURCES) {
      expect(parseCrmFormOrderInput(valid({ source: code })).ok, code).toBe(true);
    }
    for (const courier of ["", "FAN", "victor", "np adresa", undefined, 3]) {
      expect(fieldsOf(valid({ courier })), String(courier)).toContain("courier");
    }
    for (const source of ["", "X", "f", "FB", undefined]) {
      expect(fieldsOf(valid({ source })), String(source)).toContain("source");
    }
  });

  test("comentariul e opțional; unul gol se ignoră, unul prea lung se respinge", () => {
    for (const comment of [undefined, null, "", "   "]) {
      const parsed = parseCrmFormOrderInput(valid({ comment }));
      expect(parsed.ok && parsed.value.comment, String(comment)).toBeNull();
    }
    expect(fieldsOf(valid({ comment: "c".repeat(1001) }))).toContain("comment");
    expect(fieldsOf(valid({ comment: 5 }))).toContain("comment");
  });

  test("cheia de idempotență trebuie să existe și să aibă forma așteptată", () => {
    for (const idempotencyKey of [undefined, "", "scurt", "are spatii in ea 12345", "x".repeat(101), 12345678]) {
      expect(fieldsOf(valid({ idempotencyKey })), String(idempotencyKey)).toContain("idempotencyKey");
    }
    expect(parseCrmFormOrderInput(valid({ idempotencyKey: "abcdefgh" })).ok).toBe(true);
  });

  test("cel puțin o linie; cel mult MAX_ORDER_LINES; fără SKU repetat", () => {
    expect(fieldsOf(valid({ lines: [] }))).toContain("lines");
    expect(fieldsOf(valid({ lines: undefined }))).toContain("lines");
    const many = Array.from({ length: MAX_ORDER_LINES + 1 }, (_, index) => ({ sku: `SKU-${index}`, quantity: 1 }));
    expect(fieldsOf(valid({ lines: many }))).toContain("lines");
    expect(
      errorsOf(valid({ lines: [{ sku: "SD40985", quantity: 1 }, { sku: "SD40985", quantity: 2 }] })).map((e) => e.field),
    ).toEqual(["lines[1].sku"]);
    expect(fieldsOf(valid({ lines: [{ quantity: 1 }] }))).toEqual(["lines[0].sku"]);
  });

  test("cantitatea e un număr întreg între 1 și 99", () => {
    for (const quantity of [0, -1, 100, 1.5, "abc", "1.5", "", null, undefined, 1e3]) {
      expect(fieldsOf(valid({ lines: [{ sku: "SD40985", quantity }] })), String(quantity)).toEqual(["lines[0].quantity"]);
    }
    for (const quantity of [1, 2, 99, "3", " 7 "]) {
      const parsed = parseCrmFormOrderInput(valid({ lines: [{ sku: "SD40985", quantity }] }));
      expect(parsed.ok, String(quantity)).toBe(true);
    }
  });

  test("prețul cerut: număr cu punct sau virgulă, în sutimi; negativ, text sau prea mare se respinge", () => {
    const priceOf = (price: unknown) => {
      const parsed = parseCrmFormOrderInput(valid({ lines: [{ sku: "SD40985", quantity: 1, price }] }));
      return parsed.ok ? parsed.value.lines[0]?.priceCents : "respins";
    };
    expect(priceOf(undefined)).toBeNull();
    expect(priceOf(null)).toBeNull();
    expect(priceOf("")).toBeNull();
    expect(priceOf(270)).toBe(27000);
    expect(priceOf("196.67")).toBe(19667);
    expect(priceOf("196,67")).toBe(19667);
    expect(priceOf(0)).toBe(0);
    for (const bad of ["-5", "abc", "1e3", "12.345x", true, {}, [], "99999999999"]) {
      expect(priceOf(bad), String(bad)).toBe("respins");
    }
    expect(priceOf(String((MAX_UNIT_PRICE_CENTS + 100) / 100))).toBe("respins");
    expect(priceOf(String(MAX_UNIT_PRICE_CENTS / 100))).toBe(MAX_UNIT_PRICE_CENTS);
  });

  test("motivul prețului se curăță; unul gol devine null", () => {
    const reasonOf = (priceReason: unknown) => {
      const parsed = parseCrmFormOrderInput(valid({ lines: [{ sku: "SD40985", quantity: 1, price: 250, priceReason }] }));
      return parsed.ok ? parsed.value.lines[0]?.priceReason : "respins";
    };
    expect(reasonOf("  client fidel \n")).toBe("client fidel");
    expect(reasonOf("   ")).toBeNull();
    expect(reasonOf(undefined)).toBeNull();
    expect(reasonOf("m".repeat(501))).toBe("respins");
    expect(reasonOf(7)).toBe("respins");
  });

  test("toate greșelile se întorc deodată, cu câmpul fiecăreia", () => {
    expect(fieldsOf({})).toEqual(["idempotencyKey", "phone", "name", "address", "courier", "source", "lines"]);
    expect(fieldsOf("nu e obiect")).toContain("phone");
    expect(fieldsOf(null)).toContain("lines");
  });
});

const AVOCADO: CatalogOffer[] = [
  { quantity: 1, priceCents: 27000, deliveryIncluded: false },
  { quantity: 2, priceCents: 47000, deliveryIncluded: true },
  { quantity: 3, priceCents: 59000, deliveryIncluded: true },
];

describe("prețul implicit al liniei", () => {
  test("1, 2 și 3 bucăți: totalul ofertei exacte; prețul pe bucată rotunjit la 2 zecimale", () => {
    expect(defaultLinePricing(AVOCADO, 1)).toEqual({ unitPriceCents: 27000, lineTotalCents: 27000 });
    expect(defaultLinePricing(AVOCADO, 2)).toEqual({ unitPriceCents: 23500, lineTotalCents: 47000 });
    // 590 / 3 = 196,67 — dar totalul rămâne 590,00, nu 3 × 196,67 = 590,01.
    expect(defaultLinePricing(AVOCADO, 3)).toEqual({ unitPriceCents: 19667, lineTotalCents: 59000 });
  });

  test("peste 3 bucăți: prețul unitar din catalog (oferta de 1 bucată) × cantitatea", () => {
    expect(defaultLinePricing(AVOCADO, 4)).toEqual({ unitPriceCents: 27000, lineTotalCents: 108000 });
    expect(defaultLinePricing(AVOCADO, 10)).toEqual({ unitPriceCents: 27000, lineTotalCents: 270000 });
    expect(defaultLinePricing(AVOCADO, 99)).toEqual({ unitPriceCents: 27000, lineTotalCents: 2673000 });
  });

  test("un produs cu o singură ofertă: orice cantitate se prețuiește cu oferta de 1 bucată", () => {
    const single: CatalogOffer[] = [{ quantity: 1, priceCents: 10000, deliveryIncluded: false }];
    expect(defaultLinePricing(single, 1)).toEqual({ unitPriceCents: 10000, lineTotalCents: 10000 });
    expect(defaultLinePricing(single, 2)).toEqual({ unitPriceCents: 10000, lineTotalCents: 20000 });
  });

  test("fără oferta de 1 bucată și fără oferta exactă nu există preț", () => {
    expect(defaultLinePricing([], 1)).toBeNull();
    expect(defaultLinePricing([{ quantity: 2, priceCents: 47000, deliveryIncluded: true }], 1)).toBeNull();
    expect(defaultLinePricing([{ quantity: 2, priceCents: 47000, deliveryIncluded: true }], 3)).toBeNull();
    expect(defaultLinePricing([{ quantity: 2, priceCents: 47000, deliveryIncluded: true }], 2)).toEqual({
      unitPriceCents: 23500,
      lineTotalCents: 47000,
    });
  });
});

describe("prețul cerut de operator", () => {
  const line = (priceCents: number | null, priceReason: string | null, quantity = 2) => ({
    quantity,
    priceCents,
    priceReason,
  });

  test("fără preț sau cu prețul din catalog: nicio modificare și nu cere motiv", () => {
    expect(resolveLinePricing(AVOCADO, line(null, null))).toEqual({
      ok: true,
      pricing: { unitPriceCents: 23500, lineTotalCents: 47000 },
      override: null,
    });
    expect(resolveLinePricing(AVOCADO, line(23500, null))).toMatchObject({ ok: true, override: null });
    // Prețul de 3 bucăți, 196,67, e cel din catalog: totalul rămâne cel exact.
    expect(resolveLinePricing(AVOCADO, line(19667, null, 3))).toEqual({
      ok: true,
      pricing: { unitPriceCents: 19667, lineTotalCents: 59000 },
      override: null,
    });
    // Un motiv dat degeaba nu creează o modificare.
    expect(resolveLinePricing(AVOCADO, line(23500, "motiv inutil"))).toMatchObject({ ok: true, override: null });
  });

  test("preț diferit fără motiv se respinge", () => {
    expect(resolveLinePricing(AVOCADO, line(20000, null))).toEqual({ ok: false, error: "price_reason_required" });
    expect(resolveLinePricing(AVOCADO, line(0, null))).toEqual({ ok: false, error: "price_reason_required" });
  });

  test("preț diferit cu motiv: totalul liniei devine cantitate × preț; catalogul rămâne în modificare", () => {
    expect(resolveLinePricing(AVOCADO, line(20000, "client fidel"))).toEqual({
      ok: true,
      pricing: { unitPriceCents: 20000, lineTotalCents: 40000 },
      override: { catalogUnitPriceCents: 23500, reason: "client fidel" },
    });
    expect(resolveLinePricing(AVOCADO, line(0, "cadou", 1))).toEqual({
      ok: true,
      pricing: { unitPriceCents: 0, lineTotalCents: 0 },
      override: { catalogUnitPriceCents: 27000, reason: "cadou" },
    });
  });

  test("fără ofertă pentru cantitate nu se poate prețui, nici cu preț cerut", () => {
    expect(resolveLinePricing([], line(10000, "motiv"))).toEqual({ ok: false, error: "no_offer" });
  });
});

describe("id-ul comenzii derivat din cheia formularului", () => {
  test("e determinist, e un UUID valid și diferă după cont sau cheie", () => {
    const id = deriveFormOrderId("user-1", KEY);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deriveFormOrderId("user-1", KEY)).toBe(id);
    expect(deriveFormOrderId("user-2", KEY)).not.toBe(id);
    expect(deriveFormOrderId("user-1", `${KEY}x`)).not.toBe(id);
  });
});

describe("paginile pe care poate crea comenzi fiecare rol", () => {
  const pagesOf = (role: CrmRole, page: "Skin Look" | "Online" | null) =>
    creatablePages({ role, page, active: true });

  test("operatorul numai pe a lui; owner-ul și apelurile pe ambele; restul pe niciuna", () => {
    expect(pagesOf("operator", "Skin Look")).toEqual(["Skin Look"]);
    expect(pagesOf("operator", "Online")).toEqual(["Online"]);
    expect(pagesOf("owner", null)).toEqual(["Skin Look", "Online"]);
    expect(pagesOf("caller", null)).toEqual(["Skin Look", "Online"]);
    for (const role of CRM_ROLES.filter((value) => !["operator", "owner", "caller"].includes(value))) {
      expect(pagesOf(role, null), role).toEqual([]);
    }
  });

  test("un cont inactiv nu poate crea nicăieri", () => {
    expect(creatablePages({ role: "owner", page: null, active: false })).toEqual([]);
  });
});

describe("codul de eroare păstrat pentru scrierea în foaie", () => {
  test("păstrează codurile cunoscute", () => {
    expect(describeSheetError(new Error("sheet_missing_headers:external_key,operator"))).toBe(
      "sheet_missing_headers:external_key,operator",
    );
    expect(describeSheetError(new Error("sheet_not_configured:Skin Look"))).toBe("sheet_not_configured:Skin Look");
    expect(describeSheetError(new Error("sheet_append_receipt_missing"))).toBe("sheet_append_receipt_missing");
    expect(describeSheetError(new Error("sheet_write_conflict:7,8"))).toBe("sheet_write_conflict:7,8");
    expect(describeSheetError(new Error("sheet_write_conflict:found_2_of_3"))).toBe("sheet_write_conflict:found_2_of_3");
  });

  test("o eroare Google se reduce la cod, iar textul liber (cu posibile date de client) nu se păstrează", () => {
    const withCode = Object.assign(new Error("Invalid value at values[0]: Ion Popescu 069123456"), { code: 400 });
    expect(describeSheetError(withCode)).toBe("sheet_write_failed:400");
    expect(describeSheetError(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))).toBe("sheet_write_failed:ETIMEDOUT");
    expect(describeSheetError(new Error("Ion Popescu 069123456 nu există"))).toBe("sheet_write_failed");
    expect(describeSheetError("text")).toBe("sheet_write_failed");
    expect(describeSheetError(null)).toBe("sheet_write_failed");
    expect(describeSheetError(new Error(`sheet_${"x".repeat(250)}`))).toBe("sheet_write_failed");
  });
});

describe("mesajul pentru operator după starea scrierii", () => {
  test("scrisă: rândul și prefixul ID-ului paginii; reîncercare: nu o introduce a doua oară; operator: manual", () => {
    expect(describeSheetState("Skin Look", { status: "written", rowNumbers: [8421], errorCode: null })).toContain(
      "rândul 8421",
    );
    expect(describeSheetState("Skin Look", { status: "written", rowNumbers: [8421, 8422], errorCode: null })).toContain(
      "rândurile 8421, 8422",
    );
    expect(describeSheetState("Skin Look", { status: "written", rowNumbers: null, errorCode: null })).toContain("S…");
    expect(describeSheetState("Online", { status: "written", rowNumbers: [5], errorCode: null })).toContain("D…");
    expect(describeSheetState("Online", { status: "retry", rowNumbers: null, errorCode: "x" })).toContain(
      "nu o introduce a doua oară",
    );
    expect(describeSheetState("Online", { status: "needs_operator", rowNumbers: null, errorCode: "x" })).toContain(
      "Introdu comanda manual",
    );
    expect(describeSheetState("Online", { status: "writing", rowNumbers: null, errorCode: null })).toContain("1–2 minute");
    expect(describeSheetState("Online", { status: "pending", rowNumbers: null, errorCode: null })).toContain(
      "nu o introduce a doua oară",
    );
  });
});
