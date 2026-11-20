import { describe, expect, test } from "vitest";

import {
  CRM_ACTIONS,
  CRM_PAGES,
  CRM_ROLES,
  can,
  isCrmPage,
  isCrmRole,
  listAllowedActions,
  type CrmAction,
  type CrmPage,
  type CrmPermissionUser,
  type CrmRole,
} from "../../src/crm/permissions.js";

const SKIN: CrmPage = "Skin Look";
const ONLINE: CrmPage = "Online";

function user(role: string, page: string | null = null, active = true): CrmPermissionUser {
  return { role, page, active };
}

/**
 * Matricea din decizia proprietarului (DECISIONS.md, 15.11.2026), scrisă separat de implementare,
 * ca testul să prindă o abatere în oricare dintre cele două locuri.
 */
const EXPECTED: Record<CrmRole, readonly CrmAction[]> = {
  owner: [
    "order.create",
    "order.edit",
    "order.confirm",
    "order.cancel",
    "order.call_result",
    "order.view",
    "order.view_phone",
    "customer.search_phone",
    "delivery.handover",
    "delivery.set_courier",
    "delivery.returned_physically",
    "delivery.exchange",
    "payment.view",
    "payment.edit",
    "report.accounting_writeoff",
    "export.csv",
    "catalog.edit_prices",
    "users.manage",
    "audit.view",
  ],
  operator: [
    "order.create",
    "order.edit",
    "order.confirm",
    "order.cancel",
    "order.call_result",
    "order.view",
    "order.view_phone",
    "customer.search_phone",
    "delivery.set_courier",
  ],
  caller: [
    "order.create",
    "order.confirm",
    "order.cancel",
    "order.call_result",
    "order.view",
    "order.view_phone",
    "customer.search_phone",
  ],
  logistics: [
    "order.view",
    "order.view_phone",
    "delivery.handover",
    "delivery.set_courier",
    "delivery.returned_physically",
    "delivery.exchange",
  ],
  content: ["order.view"],
  accounting: ["order.view", "payment.view", "report.accounting_writeoff", "export.csv"],
};

function accountFor(role: CrmRole, page: CrmPage): CrmPermissionUser {
  return user(role, role === "operator" ? page : null);
}

describe("crm permissions: câte o acțiune permisă și una interzisă pentru fiecare rol", () => {
  test("owner: totul, dar nu o acțiune de editare a ID-ului comenzii (nu există)", () => {
    expect(can(user("owner"), "users.manage")).toBe(true);
    expect(can(user("owner"), "payment.edit")).toBe(true);
    expect(can(user("owner"), "order.edit_id")).toBe(false);
  });

  test("operator: pe pagina lui da, plăți nu", () => {
    const operator = user("operator", "Skin Look");
    expect(can(operator, "order.edit", { page: SKIN })).toBe(true);
    expect(can(operator, "payment.edit", { page: SKIN })).toBe(false);
  });

  test("caller (Operator): creează comenzi, nu le editează", () => {
    const caller = user("caller");
    expect(can(caller, "order.create")).toBe(true);
    expect(can(caller, "order.edit")).toBe(false);
  });

  test("logistics (Victor): predarea la curier da, anularea nu", () => {
    const logistics = user("logistics");
    expect(can(logistics, "delivery.handover")).toBe(true);
    expect(can(logistics, "order.cancel")).toBe(false);
  });

  test("content (Doina): vede comenzile, dar nu telefoanele", () => {
    const content = user("content");
    expect(can(content, "order.view")).toBe(true);
    expect(can(content, "order.view_phone")).toBe(false);
  });

  test("accounting: vede plățile, nu schimbă statusul comenzii", () => {
    const accounting = user("accounting");
    expect(can(accounting, "payment.view")).toBe(true);
    expect(can(accounting, "order.confirm")).toBe(false);
  });
});

describe("crm permissions: matricea completă, rol cu rol și acțiune cu acțiune", () => {
  for (const role of CRM_ROLES) {
    for (const page of CRM_PAGES) {
      test(`${role} pe ${page} are exact drepturile din decizie`, () => {
        const account = accountFor(role, page);
        const allowed = CRM_ACTIONS.filter((action) => can(account, action, { page }));
        expect(allowed).toEqual(CRM_ACTIONS.filter((action) => EXPECTED[role].includes(action)));
      });
    }
  }

  test("nimeni în afară de owner nu are plăți de editat, prețuri, conturi sau jurnal", () => {
    for (const role of CRM_ROLES.filter((value) => value !== "owner")) {
      const account = accountFor(role, SKIN);
      for (const action of ["payment.edit", "catalog.edit_prices", "users.manage", "audit.view"] as const) {
        expect(can(account, action, { page: SKIN })).toBe(false);
      }
    }
  });

  test("setul de acțiuni nu conține nicio acțiune de editare a ID-ului comenzii", () => {
    expect(CRM_ACTIONS.filter((action) => /(^|[._])(set_|edit_|change_)?id($|[._])/.test(action))).toEqual([]);
    for (const role of CRM_ROLES) {
      for (const action of ["order.edit_id", "order.set_id", "order.change_id", "order.id.edit"]) {
        expect(can(accountFor(role, SKIN), action, { page: SKIN })).toBe(false);
      }
    }
  });
});

describe("crm permissions: pagina operatorului", () => {
  test("operatorul Skin Look lucrează pe Skin Look și nu pe Online", () => {
    const operator = user("operator", "Skin Look");
    for (const action of EXPECTED.operator.filter((value) => value !== "customer.search_phone")) {
      expect(can(operator, action, { page: SKIN })).toBe(true);
      expect(can(operator, action, { page: ONLINE })).toBe(false);
    }
  });

  test("operatorul Online lucrează pe Online și nu pe Skin Look", () => {
    const operator = user("operator", "Online");
    expect(can(operator, "order.confirm", { page: ONLINE })).toBe(true);
    expect(can(operator, "order.confirm", { page: SKIN })).toBe(false);
  });

  test("căutarea clientului după telefon merge pe ambele pagini, cu sau fără pagină în context", () => {
    const operator = user("operator", "Skin Look");
    expect(can(operator, "customer.search_phone", { page: SKIN })).toBe(true);
    expect(can(operator, "customer.search_phone", { page: ONLINE })).toBe(true);
    expect(can(operator, "customer.search_phone")).toBe(true);
  });

  test("fără pagina resursei în context, operatorul nu primește drepturi legate de pagină", () => {
    const operator = user("operator", "Skin Look");
    expect(can(operator, "order.view")).toBe(false);
    expect(can(operator, "order.view", {})).toBe(false);
  });

  test("operator cu pagină lipsă sau necunoscută: refuzat", () => {
    expect(can(user("operator", null), "order.view", { page: SKIN })).toBe(false);
    expect(can(user("operator", "Altceva"), "order.view", { page: SKIN })).toBe(false);
  });

  test("celelalte roluri lucrează pe ambele pagini", () => {
    for (const page of CRM_PAGES) {
      expect(can(user("caller"), "order.create", { page })).toBe(true);
      expect(can(user("logistics"), "delivery.handover", { page })).toBe(true);
      expect(can(user("accounting"), "export.csv", { page })).toBe(true);
      expect(can(user("content"), "order.view", { page })).toBe(true);
      expect(can(user("owner"), "users.manage", { page })).toBe(true);
    }
  });
});

describe("crm permissions: fail-closed", () => {
  test("cont inactiv: nicio acțiune, pentru niciun rol", () => {
    for (const role of CRM_ROLES) {
      for (const page of CRM_PAGES) {
        for (const action of CRM_ACTIONS) {
          expect(can({ ...accountFor(role, page), active: false }, action, { page })).toBe(false);
        }
      }
    }
  });

  test("`active` care nu e exact true nu dă drepturi", () => {
    for (const active of ["true", 1, undefined, null]) {
      expect(can({ role: "owner", page: null, active } as unknown as CrmPermissionUser, "users.manage")).toBe(false);
    }
  });

  test("acțiune necunoscută: refuzată, chiar și pentru owner", () => {
    for (const action of ["order.delete", "", "ORDER.VIEW", "users.manage ", "order", "constructor", "__proto__", "toString"]) {
      expect(can(user("owner"), action)).toBe(false);
    }
  });

  test("rol necunoscut: refuzat, inclusiv nume moștenite de la Object", () => {
    for (const role of ["admin", "", "OWNER", "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      for (const action of ["order.view", "users.manage", "constructor"]) {
        expect(can(user(role), action)).toBe(false);
      }
    }
  });
});

describe("crm permissions: lista acțiunilor permise (pentru /crm/me)", () => {
  test("fiecare rol primește exact lista lui, în ordinea CRM_ACTIONS", () => {
    for (const role of CRM_ROLES) {
      const account = accountFor(role, SKIN);
      expect(listAllowedActions({ ...account, active: true })).toEqual(
        CRM_ACTIONS.filter((action) => EXPECTED[role].includes(action)),
      );
    }
  });

  test("operatorul vede acțiunile pe propria pagină, inclusiv căutarea după telefon", () => {
    expect(listAllowedActions(user("operator", "Online"))).toContain("customer.search_phone");
    expect(listAllowedActions(user("operator", "Online"))).toContain("order.edit");
    expect(listAllowedActions(user("operator", "Online"))).not.toContain("payment.edit");
  });

  test("operator fără pagină, cont inactiv sau rol necunoscut: doar ce e permis, adică aproape nimic", () => {
    expect(listAllowedActions(user("operator", null))).toEqual(["customer.search_phone"]);
    expect(listAllowedActions(user("owner", null, false))).toEqual([]);
    expect(listAllowedActions(user("admin"))).toEqual([]);
  });
});

describe("crm permissions: ajutoare de validare", () => {
  test("isCrmRole și isCrmPage acceptă numai valorile cunoscute", () => {
    for (const role of CRM_ROLES) expect(isCrmRole(role)).toBe(true);
    for (const value of ["admin", "", "Owner", null, undefined, 3, "constructor"]) {
      expect(isCrmRole(value)).toBe(false);
    }
    expect(isCrmPage("Skin Look")).toBe(true);
    expect(isCrmPage("Online")).toBe(true);
    for (const value of ["Skin", "skin", "skin look", "online", "", null, undefined, 1]) expect(isCrmPage(value)).toBe(false);
  });
});
