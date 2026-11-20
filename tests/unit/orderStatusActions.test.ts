import { describe, expect, test } from "vitest";

import { canOnOrderPage } from "../../src/crm/crmOrderQueries.js";
import {
  STATUS_ACTIONS,
  STATUS_ACTION_DEFINITIONS,
  STATUS_CONFLICT_ERROR_PREFIX,
  actionForSheetValue,
  availableStatusActions,
  checkTransition,
  deriveOrderStatuses,
  describeStatusSync,
  isStatusAction,
  sanitizeSheetStatus,
  sheetStatusFromConflictError,
  type StatusAction,
} from "../../src/crm/orderStatusActions.js";
import { CRM_ACTIONS, CRM_ROLES, type CrmPage, type CrmPermissionUser, type CrmRole } from "../../src/crm/permissions.js";
import { mapCrmStatus } from "../../src/import/crmSheetRows.js";

/** Cele șapte acțiuni din plan, cu valoarea scrisă în foaie, statusul din Data Core, dreptul și confirmarea. */
const EXPECTED_ACTIONS: Record<
  StatusAction,
  { label: string; sheet: string; status: string; permission: string; confirm: boolean }
> = {
  on_hold: { label: "În așteptare", sheet: "16. In asteptare", status: "on_hold", permission: "order.call_result", confirm: false },
  call_again: { label: "Apel repetat", sheet: "14. Apel repetat", status: "on_hold", permission: "order.call_result", confirm: false },
  no_answer: { label: "Nu a răspuns", sheet: "15. Nu a raspuns", status: "no_answer", permission: "order.call_result", confirm: false },
  cancel: { label: "Anulată", sheet: "4. Anulat", status: "cancelled", permission: "order.cancel", confirm: true },
  handover: { label: "Predată curierului", sheet: "3. Livrat", status: "handed_to_courier_legacy", permission: "delivery.handover", confirm: true },
  returned_physically: {
    label: "Returnată fizic (refuz)",
    sheet: "5. Refuz",
    status: "refused_legacy",
    permission: "delivery.returned_physically",
    confirm: true,
  },
  exchange_returned: {
    label: "Schimb returnat",
    sheet: "18. Schimb returnat",
    status: "exchange_returned_legacy",
    permission: "delivery.exchange",
    confirm: true,
  },
};

const OPEN_ACTIONS: StatusAction[] = ["on_hold", "call_again", "no_answer", "cancel", "handover"];
const AFTER_HANDOVER_ACTIONS: StatusAction[] = ["returned_physically", "exchange_returned"];

/** Tabelul de tranziții din plan, scris de mână: statusul curent din Data Core → acțiunile permise. */
const EXPECTED_ALLOWED: Record<string, StatusAction[]> = {
  pre_order: OPEN_ACTIONS,
  pending_approval: OPEN_ACTIONS,
  approved: OPEN_ACTIONS,
  on_hold: OPEN_ACTIONS,
  no_answer: OPEN_ACTIONS,
  handed_to_courier_legacy: AFTER_HANDOVER_ACTIONS,
  cancelled: [],
  refused_legacy: [],
  exchange_returned_legacy: [],
  // Un status necunoscut nu permite nimic.
  status_necunoscut: [],
};

describe("acțiunile de status", () => {
  test("sunt exact cele șapte din plan, fiecare cu valoarea din foaie, statusul din Data Core, dreptul și confirmarea ei", () => {
    expect([...STATUS_ACTIONS].sort()).toEqual(Object.keys(EXPECTED_ACTIONS).sort());
    for (const action of STATUS_ACTIONS) {
      const expected = EXPECTED_ACTIONS[action];
      const definition = STATUS_ACTION_DEFINITIONS[action];
      expect(definition.action, action).toBe(action);
      expect(definition.label, action).toBe(expected.label);
      expect(definition.sheetValue, action).toBe(expected.sheet);
      expect(definition.orderStatus, action).toBe(expected.status);
      expect(definition.permission, action).toBe(expected.permission);
      expect(definition.confirm, action).toBe(expected.confirm);
    }
  });

  test("valoarea din foaie a fiecărei acțiuni se mapează la statusul din Data Core cu aceeași funcție ca importul", () => {
    for (const action of STATUS_ACTIONS) {
      const definition = STATUS_ACTION_DEFINITIONS[action];
      expect(mapCrmStatus(definition.sheetValue), action).toBe(definition.orderStatus);
    }
  });

  test("valorile din foaie sunt distincte și fiecare drept există în matricea CRM", () => {
    const values = STATUS_ACTIONS.map((action) => STATUS_ACTION_DEFINITIONS[action].sheetValue);
    expect(new Set(values).size).toBe(STATUS_ACTIONS.length);
    for (const action of STATUS_ACTIONS) {
      expect(CRM_ACTIONS as readonly string[], action).toContain(STATUS_ACTION_DEFINITIONS[action].permission);
    }
  });
});

describe("tranzițiile permise", () => {
  test("fiecare pereche status × acțiune: permis sau interzis, exact ca în plan", () => {
    let checked = 0;
    for (const [status, allowed] of Object.entries(EXPECTED_ALLOWED)) {
      for (const action of STATUS_ACTIONS) {
        // Statusul din foaie al comenzii nu e știut aici (null): nu poate declanșa refuzul „deja în acest status”.
        const result = checkTransition(status, null, action);
        expect(result.ok, `${status} → ${action}`).toBe(allowed.includes(action));
        if (!result.ok) expect(result.reason, `${status} → ${action}`).toBe("not_allowed");
        checked += 1;
      }
    }
    expect(checked).toBe(Object.keys(EXPECTED_ALLOWED).length * STATUS_ACTIONS.length);
  });

  test("aceeași valoare ca cea curentă din foaie: refuz „deja în acest status”, indiferent de majuscule și spații", () => {
    for (const action of STATUS_ACTIONS) {
      const { sheetValue, orderStatus } = STATUS_ACTION_DEFINITIONS[action];
      for (const variant of [sheetValue, sheetValue.toUpperCase(), `  ${sheetValue.replace(" ", "   ")} `]) {
        expect(checkTransition(orderStatus, variant, action), `${action} „${variant}”`).toEqual({ ok: false, reason: "same_status" });
      }
    }
  });

  test("`on_hold` și `call_again` au același status în Data Core, dar valori diferite în foaie: schimbarea între ele e permisă", () => {
    expect(checkTransition("on_hold", "16. In asteptare", "call_again")).toEqual({ ok: true });
    expect(checkTransition("on_hold", "14. Apel repetat", "on_hold")).toEqual({ ok: true });
    expect(checkTransition("on_hold", "14. Apel repetat", "call_again")).toEqual({ ok: false, reason: "same_status" });
    expect(checkTransition("on_hold", "16. In asteptare", "on_hold")).toEqual({ ok: false, reason: "same_status" });
  });

  test("o valoare diferită din foaie nu schimbă tabelul: tot ce nu e în tabel rămâne interzis", () => {
    expect(checkTransition("cancelled", "4. Anulat", "on_hold")).toEqual({ ok: false, reason: "not_allowed" });
    expect(checkTransition("handed_to_courier_legacy", "3. Livrat", "cancel")).toEqual({ ok: false, reason: "not_allowed" });
    expect(checkTransition("pre_order", "1. Precomanda", "returned_physically")).toEqual({ ok: false, reason: "not_allowed" });
    expect(checkTransition("pre_order", "1. Precomanda", "exchange_returned")).toEqual({ ok: false, reason: "not_allowed" });
    expect(checkTransition("pre_order", "1. Precomanda", "handover")).toEqual({ ok: true });
  });
});

describe("cele trei statusuri derivate", () => {
  type Row = { status: string; order: string; delivery: string };
  const ROWS: Row[] = [
    { status: "pre_order", order: "Precomandă", delivery: "Nepredată" },
    { status: "pending_approval", order: "Precomandă", delivery: "Nepredată" },
    { status: "approved", order: "Precomandă", delivery: "Nepredată" },
    { status: "on_hold", order: "În așteptare", delivery: "Nepredată" },
    { status: "no_answer", order: "Nu a răspuns", delivery: "Nepredată" },
    { status: "cancelled", order: "Anulată", delivery: "Nepredată" },
    { status: "handed_to_courier_legacy", order: "Confirmată", delivery: "Predată curierului" },
    { status: "refused_legacy", order: "Confirmată", delivery: "Returnată fizic" },
    { status: "exchange_returned_legacy", order: "Confirmată", delivery: "Schimb returnat" },
  ];

  test("comanda și livrarea, pentru fiecare status din Data Core", () => {
    for (const row of ROWS) {
      const derived = deriveOrderStatuses({ status: row.status, paymentMatched: null });
      expect(derived.order, row.status).toBe(row.order);
      expect(derived.delivery, row.status).toBe(row.delivery);
    }
    expect(deriveOrderStatuses({ status: "status_necunoscut", paymentMatched: null })).toEqual({ order: "—", delivery: "—", payment: null });
  });

  test("fără dreptul `payment.view` (paymentMatched null) plata nu se derivă deloc", () => {
    for (const row of ROWS) expect(deriveOrderStatuses({ status: row.status, paymentMatched: null }).payment, row.status).toBeNull();
  });

  test("plata: „Încasată” cu o potrivire, altfel după predare / după retur sau anulare / înainte de predare", () => {
    const withoutMatch: Record<string, string> = {
      pre_order: "—",
      pending_approval: "—",
      approved: "—",
      on_hold: "—",
      no_answer: "—",
      handed_to_courier_legacy: "Fără încasare asociată",
      refused_legacy: "Nu se încasează",
      exchange_returned_legacy: "Nu se încasează",
      cancelled: "Nu se încasează",
      status_necunoscut: "—",
    };
    for (const [status, expected] of Object.entries(withoutMatch)) {
      expect(deriveOrderStatuses({ status, paymentMatched: false }).payment, status).toBe(expected);
      expect(deriveOrderStatuses({ status, paymentMatched: true }).payment, `${status} + potrivire`).toBe("Încasată");
    }
  });
});

describe("acțiunile oferite unui cont", () => {
  const user = (role: CrmRole, page: CrmPage | null = null): CrmPermissionUser => ({ role, page, active: true });
  const offered = (account: CrmPermissionUser, status: string, orderPage: CrmPage | null, legacyStatus: string | null = "1. Precomanda"): StatusAction[] =>
    availableStatusActions(
      { status, legacyStatus, hasSheet: orderPage !== null },
      (permission) => canOnOrderPage(account, permission, orderPage),
    ).map((definition) => definition.action);

  test("operatorul: apelurile și anularea pe pagina lui; nu predarea la curier, nu retururile", () => {
    expect(offered(user("operator", "Skin Look"), "pre_order", "Skin Look")).toEqual(["on_hold", "call_again", "no_answer", "cancel"]);
    expect(offered(user("operator", "Skin Look"), "handed_to_courier_legacy", "Skin Look", "3. Livrat")).toEqual([]);
  });

  test("operatorul nu primește nimic pe pagina celuilalt operator", () => {
    expect(offered(user("operator", "Skin Look"), "pre_order", "Online")).toEqual([]);
    expect(offered(user("operator", "Online"), "pre_order", "Skin Look")).toEqual([]);
  });

  test("apelurile (Operator): rezultatul apelului și anularea, pe ambele pagini", () => {
    for (const page of ["Skin Look", "Online"] as const) {
      expect(offered(user("caller"), "on_hold", page, "16. In asteptare")).toEqual(["call_again", "no_answer", "cancel"]);
    }
  });

  test("logistica (Victor): predarea la curier; după predare, returul fizic și schimbul; niciodată anularea", () => {
    expect(offered(user("logistics"), "pre_order", "Online")).toEqual(["handover"]);
    expect(offered(user("logistics"), "handed_to_courier_legacy", "Skin Look", "3. Livrat")).toEqual(["returned_physically", "exchange_returned"]);
    expect(offered(user("logistics"), "on_hold", "Skin Look", "16. In asteptare")).not.toContain("cancel");
  });

  test("ownerul primește tot ce permite tabelul, inclusiv pe comenzile fără pagină; ceilalți nimic acolo", () => {
    expect(offered(user("owner"), "pre_order", "Skin Look")).toEqual(OPEN_ACTIONS);
    expect(offered(user("owner"), "handed_to_courier_legacy", "Online", "3. Livrat")).toEqual(AFTER_HANDOVER_ACTIONS);
    expect(offered(user("owner"), "pre_order", null, null)).toEqual(OPEN_ACTIONS);
    for (const role of CRM_ROLES.filter((candidate) => candidate !== "owner")) {
      const account = user(role, role === "operator" ? "Skin Look" : null);
      expect(offered(account, "pre_order", null, null), role).toEqual([]);
    }
  });

  test("conținutul și contabilitatea nu primesc nicio acțiune", () => {
    for (const role of ["content", "accounting"] as const) {
      for (const status of Object.keys(EXPECTED_ALLOWED)) expect(offered(user(role), status, "Skin Look"), `${role} ${status}`).toEqual([]);
    }
  });

  test("un cont inactiv nu primește nimic", () => {
    const inactive: CrmPermissionUser = { role: "owner", page: null, active: false };
    expect(offered(inactive, "pre_order", "Skin Look")).toEqual([]);
  });

  test("o comandă cu pagină, dar fără status din foaie, nu primește nicio acțiune (nu are ce verifica în foaie)", () => {
    expect(offered(user("owner"), "pending_approval", "Skin Look", null)).toEqual([]);
    expect(offered(user("owner"), "approved", "Online", null)).toEqual([]);
  });

  test("acțiunea „deja în acest status” nu se mai oferă", () => {
    expect(offered(user("owner"), "on_hold", "Skin Look", "16. In asteptare")).toEqual(["call_again", "no_answer", "cancel", "handover"]);
    expect(offered(user("owner"), "cancelled", "Skin Look", "4. Anulat")).toEqual([]);
  });
});

describe("ajutoarele pentru foaie și coadă", () => {
  test("`isStatusAction` acceptă numai cele șapte nume", () => {
    for (const action of STATUS_ACTIONS) expect(isStatusAction(action)).toBe(true);
    for (const value of ["", "stergere", "ON_HOLD", "constructor", "__proto__", 7, null, undefined, {}, ["on_hold"]]) {
      expect(isStatusAction(value), String(value)).toBe(false);
    }
  });

  test("`actionForSheetValue` găsește acțiunea după valoarea din foaie, cu normalizarea importului", () => {
    for (const action of STATUS_ACTIONS) {
      const { sheetValue } = STATUS_ACTION_DEFINITIONS[action];
      expect(actionForSheetValue(sheetValue)?.action).toBe(action);
      expect(actionForSheetValue(`  ${sheetValue.toUpperCase()} `)?.action).toBe(action);
    }
    expect(actionForSheetValue("1. Precomanda")).toBeNull();
    expect(actionForSheetValue("")).toBeNull();
  });

  test("valoarea din foaie păstrată la un conflict: fără caractere de control, spații strânse, cel mult 60 de caractere", () => {
    expect(sanitizeSheetStatus("3. Livrat")).toBe("3. Livrat");
    expect(sanitizeSheetStatus("  a\u0007b\n\tc   d ")).toBe("a b c d");
    expect(sanitizeSheetStatus("")).toBe("");
    expect([...sanitizeSheetStatus("ă".repeat(100))]).toHaveLength(60);
    expect(/[\u0000-\u001F\u007F]/.test(sanitizeSheetStatus("x\u0000y\u001Fz\u007F"))).toBe(false);
  });

  test("valoarea din foaie se scoate din `last_error` numai la un conflict", () => {
    expect(sheetStatusFromConflictError(`${STATUS_CONFLICT_ERROR_PREFIX}3. Livrat`)).toBe("3. Livrat");
    expect(sheetStatusFromConflictError(STATUS_CONFLICT_ERROR_PREFIX)).toBe("");
    expect(sheetStatusFromConflictError("sheet_rows_not_found")).toBeNull();
    expect(sheetStatusFromConflictError(null)).toBeNull();
  });

  test("starea sincronizării, în cuvintele din ecran", () => {
    expect(describeStatusSync({ state: "written", sheetStatus: null, crmStatus: "x" })).toBe("Scris în foaie");
    expect(describeStatusSync({ state: "pending", sheetStatus: null, crmStatus: "x" })).toBe("Se scrie în foaie");
    expect(describeStatusSync({ state: "writing", sheetStatus: null, crmStatus: "x" })).toBe("Se scrie în foaie");
    expect(describeStatusSync({ state: "needs_operator", sheetStatus: null, crmStatus: "x" })).toBe("Necesită operator");
    expect(describeStatusSync({ state: "conflict", sheetStatus: "3. Livrat", crmStatus: "4. Anulat" })).toBe(
      "Conflict cu foaia: Statusul din foaie (3. Livrat) diferă de cel din CRM (4. Anulat)",
    );
    expect(describeStatusSync({ state: "conflict", sheetStatus: null, crmStatus: "4. Anulat" })).toContain("(gol)");
  });
});
