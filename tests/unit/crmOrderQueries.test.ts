import { describe, expect, test } from "vitest";

import {
  ORDER_FILTER_TEXT_MAX_LENGTH,
  ORDER_LIST_MAX_PAGE,
  canOnOrderPage,
  canViewUnassignedOrders,
  courierLabel,
  createdByTypeLabel,
  orderSourceLabel,
  parseFilterDate,
  parseOrderListQuery,
  visibleOrderPages,
} from "../../src/crm/crmOrderQueries.js";
import { CRM_ROLES, type CrmPermissionUser, type CrmRole } from "../../src/crm/permissions.js";

const user = (role: CrmRole, page: "Skin Look" | "Online" | null = null): CrmPermissionUser => ({ role, page, active: true });

describe("filtrele listei de comenzi (query string)", () => {
  test("fără parametri: fără filtre, pagina 1, niciun mesaj", () => {
    expect(parseOrderListQuery({})).toEqual({
      filters: { from: null, to: null, page: null, status: null, source: null, courier: null, q: null },
      search: null,
      pageNumber: 1,
      notices: [],
    });
    expect(parseOrderListQuery(undefined).pageNumber).toBe(1);
    expect(parseOrderListQuery(null).notices).toEqual([]);
    expect(parseOrderListQuery("de=2026-11-01").notices).toEqual([]);
  });

  test("valorile valide trec, cu spațiile de la capete scoase", () => {
    const parsed = parseOrderListQuery({
      de: "2026-11-01",
      pana: "2026-11-15",
      pagina: "Skin Look",
      status: " 1. Precomanda ",
      sursa: "F",
      curier: "nova_post",
      q: " 069123456 ",
      p: "3",
    });
    expect(parsed).toEqual({
      filters: {
        from: "2026-11-01",
        to: "2026-11-15",
        page: "Skin Look",
        status: "1. Precomanda",
        source: "F",
        courier: "nova_post",
        q: "069123456",
      },
      search: { kind: "phone", phone: "37369123456" },
      pageNumber: 3,
      notices: [],
    });
  });

  test("câmpurile goale trimise de formular înseamnă fără filtru, fără mesaj", () => {
    const parsed = parseOrderListQuery({ de: "", pana: "  ", pagina: "", status: "", sursa: "", curier: "", q: "", p: "" });
    expect(parsed.filters).toEqual({ from: null, to: null, page: null, status: null, source: null, courier: null, q: null });
    expect(parsed.pageNumber).toBe(1);
    expect(parsed.notices).toEqual([]);
  });

  test("fiecare valoare invalidă se ignoră cu un mesaj, fără excepție și fără să strice celelalte filtre", () => {
    const tooLong = "x".repeat(ORDER_FILTER_TEXT_MAX_LENGTH + 1);
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["de: dată inexistentă", { de: "2026-02-30" }],
      ["de: alt format", { de: "16.11.2026" }],
      ["de: prea veche", { de: "1999-12-31" }],
      ["de: prea îndepărtată", { de: "2101-01-01" }],
      ["de: repetat", { de: ["2026-11-01", "2026-11-02"] }],
      ["pana: luna 13", { pana: "2026-13-01" }],
      ["pana: ziua 0", { pana: "2026-11-00" }],
      ["pana: obiect", { pana: { $gt: "2026-11-01" } }],
      ["pagina: necunoscută", { pagina: "Altceva" }],
      ["pagina: altă scriere", { pagina: "skin look" }],
      ["curier: necunoscut", { curier: "xyz" }],
      ["curier: valoarea din foaie, nu codul", { curier: "Victor" }],
      ["status: caracter de control", { status: "pre\u0000order" }],
      ["status: rând nou", { status: "a\nb" }],
      ["status: prea lung", { status: tooLong }],
      ["sursa: caracter de control", { sursa: "F\u0007" }],
      ["sursa: prea lungă", { sursa: tooLong }],
      ["q: prea lung", { q: tooLong }],
      ["q: caracter de control", { q: "Ion\u0000" }],
      ["q: telefon invalid", { q: "123" }],
      ["q: telefon cu prea multe cifre", { q: "0691234567890" }],
      ["p: zero", { p: "0" }],
      ["p: negativ", { p: "-1" }],
      ["p: text", { p: "abc" }],
      ["p: zecimal", { p: "1.5" }],
      ["p: prea mare", { p: String(ORDER_LIST_MAX_PAGE + 1) }],
      ["p: repetat", { p: ["1", "2"] }],
    ];
    for (const [label, query] of invalid) {
      const parsed = parseOrderListQuery({ ...query, sursa: query.sursa ?? "F" });
      expect(parsed.notices, label).toHaveLength(1);
      expect(parsed.pageNumber, label).toBe(1);
      expect(parsed.search, label).toBeNull();
      // Celelalte filtre, valide, rămân.
      if (!("sursa" in query)) expect(parsed.filters.source, label).toBe("F");
    }
    const mixed = parseOrderListQuery({ de: "gresit", pana: "2026-11-15", pagina: "Online", curier: "qcn" });
    expect(mixed.filters).toMatchObject({ from: null, to: "2026-11-15", page: "Online", courier: "qcn" });
    expect(mixed.notices).toHaveLength(1);
  });

  test("mesajele nu repetă valoarea tastată", () => {
    const parsed = parseOrderListQuery({ de: "<script>alert(1)</script>", q: "123" });
    expect(parsed.notices).toHaveLength(2);
    for (const notice of parsed.notices) expect(notice).not.toMatch(/script|alert/);
  });

  test("căutarea „q” e ID din foaie, telefon normalizat sau nume", () => {
    expect(parseOrderListQuery({ q: "s5165" }).search).toEqual({ kind: "crm_id", id: "S5165" });
    expect(parseOrderListQuery({ q: "D1856" }).search).toEqual({ kind: "crm_id", id: "D1856" });
    expect(parseOrderListQuery({ q: "+373 69 123 456" }).search).toEqual({ kind: "phone", phone: "37369123456" });
    expect(parseOrderListQuery({ q: "069-123-456" }).search).toEqual({ kind: "phone", phone: "37369123456" });
    expect(parseOrderListQuery({ q: "37369123456" }).search).toEqual({ kind: "phone", phone: "37369123456" });
    expect(parseOrderListQuery({ q: "Ion Popescu" }).search).toEqual({ kind: "name", text: "Ion Popescu" });
    expect(parseOrderListQuery({ q: "100% bumbac_" }).search).toEqual({ kind: "name", text: "100% bumbac_" });
    // Fără cifre după prefix sau cu prea multe: nu e ID, e nume.
    expect(parseOrderListQuery({ q: "S" }).search).toEqual({ kind: "name", text: "S" });
    expect(parseOrderListQuery({ q: "S12345678901" }).search).toEqual({ kind: "name", text: "S12345678901" });
    expect(parseOrderListQuery({ q: "-" }).search).toEqual({ kind: "name", text: "-" });
  });

  test("data din filtru: numai zile calendaristice reale între 2000 și 2100", () => {
    expect(parseFilterDate("2024-02-29")).toBe("2024-02-29");
    expect(parseFilterDate("2026-12-31")).toBe("2026-12-31");
    expect(parseFilterDate("2000-01-01")).toBe("2000-01-01");
    expect(parseFilterDate("2100-12-31")).toBe("2100-12-31");
    for (const value of ["2025-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-1-5", "2026-11-1", "", "azi", "2026-11-15T10:00"]) {
      expect(parseFilterDate(value), value).toBeNull();
    }
  });
});

describe("drepturile pe lista și fișa comenzilor", () => {
  test("paginile vizibile: operatorul numai pagina lui, celelalte roluri ambele, contul inactiv niciuna", () => {
    expect(visibleOrderPages(user("operator", "Skin Look"))).toEqual(["Skin Look"]);
    expect(visibleOrderPages(user("operator", "Online"))).toEqual(["Online"]);
    for (const role of CRM_ROLES.filter((value) => value !== "operator")) {
      expect(visibleOrderPages(user(role)), role).toEqual(["Skin Look", "Online"]);
    }
    expect(visibleOrderPages({ role: "owner", page: null, active: false })).toEqual([]);
    expect(visibleOrderPages({ role: "necunoscut", page: null, active: true })).toEqual([]);
    expect(visibleOrderPages({ role: "operator", page: null, active: true })).toEqual([]);
  });

  test("comenzile fără pagină le vede numai ownerul", () => {
    for (const role of CRM_ROLES) {
      expect(canViewUnassignedOrders(user(role, role === "operator" ? "Skin Look" : null)), role).toBe(role === "owner");
    }
    expect(canViewUnassignedOrders({ role: "owner", page: null, active: false })).toBe(false);
  });

  test("dreptul pe pagina comenzii: pagina străină interzice operatorul, pagina lipsă interzice pe oricine în afară de owner", () => {
    const skinOperator = user("operator", "Skin Look");
    expect(canOnOrderPage(skinOperator, "order.view", "Skin Look")).toBe(true);
    expect(canOnOrderPage(skinOperator, "order.view", "Online")).toBe(false);
    expect(canOnOrderPage(skinOperator, "order.view", null)).toBe(false);
    expect(canOnOrderPage(user("owner"), "order.view", null)).toBe(true);
    expect(canOnOrderPage(user("logistics"), "order.view", null)).toBe(false);
    expect(canOnOrderPage(user("logistics"), "order.view", "Online")).toBe(true);
  });

  test("telefonul: owner, operator (pe pagina lui), apeluri și logistică; nu conținutul și nu contabilitatea", () => {
    const expected: Record<CrmRole, boolean> = {
      owner: true,
      operator: true,
      caller: true,
      logistics: true,
      content: false,
      accounting: false,
    };
    for (const role of CRM_ROLES) {
      expect(canOnOrderPage(user(role, role === "operator" ? "Skin Look" : null), "order.view_phone", "Skin Look"), role).toBe(expected[role]);
    }
    expect(canOnOrderPage(user("operator", "Skin Look"), "order.view_phone", "Online")).toBe(false);
  });

  test("plata: numai ownerul și contabilitatea", () => {
    for (const role of CRM_ROLES) {
      const allowed = role === "owner" || role === "accounting";
      expect(canOnOrderPage(user(role, role === "operator" ? "Skin Look" : null), "payment.view", "Skin Look"), role).toBe(allowed);
    }
  });
});

describe("etichetele din ecran", () => {
  test("curierul: numele din foaie, altfel numele codului, altfel nimic", () => {
    expect(courierLabel("Victor", "qcn")).toBe("Victor");
    expect(courierLabel("NP adresa", "nova_post")).toBe("NP adresa");
    expect(courierLabel(null, "posta_moldovei")).toBe("Poșta Moldovei");
    expect(courierLabel("  ", "fan_courier")).toBe("FAN Courier");
    expect(courierLabel(null, "alt_curier")).toBe("alt_curier");
    expect(courierLabel("Curier necunoscut", null)).toBe("Curier necunoscut");
    expect(courierLabel(null, null)).toBeNull();
  });

  test("originea comenzii: vânzător, formular, import, shopify; necunoscutul rămâne cum e", () => {
    expect(orderSourceLabel("F")).toBe("Vânzător AI");
    expect(orderSourceLabel("crm_form")).toBe("Formular CRM");
    expect(orderSourceLabel("crm_skin")).toBe("Import din foaie");
    expect(orderSourceLabel("crm_online")).toBe("Import din foaie");
    expect(orderSourceLabel("trend_spot")).toBe("Import din foaie");
    expect(orderSourceLabel("shopify")).toBe("Shopify");
    expect(orderSourceLabel("altceva")).toBe("altceva");
  });

  test("cine a creat comanda", () => {
    expect(createdByTypeLabel("operator")).toBe("Operator");
    expect(createdByTypeLabel("ai")).toBe("Vânzătorul AI");
    expect(createdByTypeLabel("import")).toBe("Import");
    expect(createdByTypeLabel("system")).toBe("Sistem");
    expect(createdByTypeLabel("legacy")).toBe("Preluată din foaie (legacy)");
    expect(createdByTypeLabel("altceva")).toBe("altceva");
  });
});
