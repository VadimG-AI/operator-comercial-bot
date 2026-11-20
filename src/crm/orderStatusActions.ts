/**
 * B05 pas 5: acțiunile de status ale unei comenzi din CRM, tranzițiile permise și cele trei statusuri derivate
 * (comandă, livrare, plată). Numai logică pură: nu citește și nu scrie nimic. Planul:
 * docs/superpowers/plans/2026-11-16-b05-step5-statuses.md.
 *
 * Valorile din foaie sunt cele scrise de operatori în coloana `Statut`; maparea lor la `orders.status` e cea a importului
 * (`STATUS_MAP` din `crmSheetRows.ts`, verificată în teste cu `mapCrmStatus`). Dreptul fiecărei acțiuni se verifică în
 * serviciu (`orderStatusService.ts`) cu `can(...)` din `permissions.ts`; matricea rolurilor nu se schimbă.
 */
import { lookupKey } from "../import/crmSheetRows.js";
import type { CrmAction } from "./permissions.js";

export const STATUS_ACTIONS = [
  "on_hold",
  "call_again",
  "no_answer",
  "cancel",
  "handover",
  "returned_physically",
  "exchange_returned",
] as const;
export type StatusAction = (typeof STATUS_ACTIONS)[number];

export function isStatusAction(value: unknown): value is StatusAction {
  return typeof value === "string" && (STATUS_ACTIONS as readonly string[]).includes(value);
}

export interface StatusActionDefinition {
  action: StatusAction;
  /** Numele din ecran. */
  label: string;
  /** Valoarea scrisă în coloana `Statut` a foii și în `orders.legacy_status`. */
  sheetValue: string;
  /** `orders.status` după acțiune. */
  orderStatus: string;
  /** Dreptul din matricea CRM, verificat cu `{ page: orders.page }`. */
  permission: CrmAction;
  /** Ecranul cere o confirmare simplă (`confirm()`) înainte de trimitere. */
  confirm: boolean;
}

export const STATUS_ACTION_DEFINITIONS: Readonly<Record<StatusAction, StatusActionDefinition>> = {
  on_hold: {
    action: "on_hold",
    label: "În așteptare",
    sheetValue: "16. In asteptare",
    orderStatus: "on_hold",
    permission: "order.call_result",
    confirm: false,
  },
  call_again: {
    action: "call_again",
    label: "Apel repetat",
    sheetValue: "14. Apel repetat",
    orderStatus: "on_hold",
    permission: "order.call_result",
    confirm: false,
  },
  no_answer: {
    action: "no_answer",
    label: "Nu a răspuns",
    sheetValue: "15. Nu a raspuns",
    orderStatus: "no_answer",
    permission: "order.call_result",
    confirm: false,
  },
  cancel: {
    action: "cancel",
    label: "Anulată",
    sheetValue: "4. Anulat",
    orderStatus: "cancelled",
    permission: "order.cancel",
    confirm: true,
  },
  handover: {
    action: "handover",
    label: "Predată curierului",
    sheetValue: "3. Livrat",
    orderStatus: "handed_to_courier_legacy",
    permission: "delivery.handover",
    confirm: true,
  },
  returned_physically: {
    action: "returned_physically",
    label: "Returnată fizic (refuz)",
    sheetValue: "5. Refuz",
    orderStatus: "refused_legacy",
    permission: "delivery.returned_physically",
    confirm: true,
  },
  exchange_returned: {
    action: "exchange_returned",
    label: "Schimb returnat",
    sheetValue: "18. Schimb returnat",
    orderStatus: "exchange_returned_legacy",
    permission: "delivery.exchange",
    confirm: true,
  },
};

/** Acțiunea care scrie `sheetValue` în foaie (comparație cu normalizarea importului), sau `null`. */
export function actionForSheetValue(sheetValue: string): StatusActionDefinition | null {
  const key = lookupKey(sheetValue);
  return STATUS_ACTIONS.map((action) => STATUS_ACTION_DEFINITIONS[action]).find((definition) => lookupKey(definition.sheetValue) === key) ?? null;
}

/* ------------------------------------------------------------------------------------------------
 * Tranziții
 * ---------------------------------------------------------------------------------------------- */

/** Comanda încă nu a fost predată curierului: precomandă, în așteptare, fără răspuns (și comenzile AI de dinaintea foii). */
const BEFORE_HANDOVER_STATUSES: readonly string[] = ["pre_order", "pending_approval", "approved", "on_hold", "no_answer"];
const BEFORE_HANDOVER_ACTIONS: readonly StatusAction[] = ["on_hold", "call_again", "no_answer", "cancel", "handover"];
const AFTER_HANDOVER_ACTIONS: readonly StatusAction[] = ["returned_physically", "exchange_returned"];

/**
 * Acțiunile permise din statusul curent din Data Core. `cancelled`, `refused_legacy` și `exchange_returned_legacy`
 * sunt stări finale în acest pas; un status necunoscut nu permite nimic.
 */
export function actionsAllowedFrom(status: string): readonly StatusAction[] {
  if (BEFORE_HANDOVER_STATUSES.includes(status)) return BEFORE_HANDOVER_ACTIONS;
  if (status === "handed_to_courier_legacy") return AFTER_HANDOVER_ACTIONS;
  return [];
}

export type TransitionCheck = { ok: true } | { ok: false; reason: "same_status" | "not_allowed" };

/**
 * Se poate face `action` pe o comandă cu statusul `status` (Data Core) și `legacyStatus` (valoarea din foaie, dacă e
 * cunoscută)? Aceeași valoare ca cea curentă din foaie înseamnă „deja în acest status”: contează valoarea din foaie, nu
 * statusul din Data Core (`on_hold` și `call_again` au același status, dar valori diferite în foaie).
 */
export function checkTransition(status: string, legacyStatus: string | null, action: StatusAction): TransitionCheck {
  const definition = STATUS_ACTION_DEFINITIONS[action];
  if (legacyStatus !== null && lookupKey(legacyStatus) === lookupKey(definition.sheetValue)) {
    return { ok: false, reason: "same_status" };
  }
  return actionsAllowedFrom(status).includes(action) ? { ok: true } : { ok: false, reason: "not_allowed" };
}

export interface StatusOrderState {
  status: string;
  /** Valoarea din coloana `Statut` a foii, dacă comanda are una (`orders.legacy_status`). */
  legacyStatus: string | null;
  /** Comanda are pagină CRM, deci un rând în foaie în care se scrie statusul. Fără pagină nu există foaie. */
  hasSheet: boolean;
}

/**
 * Acțiunile pe care contul le poate face acum pe comandă: tranziția permisă și dreptul (`canDo` primește dreptul din
 * matrice și îl verifică pentru pagina comenzii). O comandă cu pagină, dar fără status din foaie, nu primește nimic:
 * nu există o valoare din foaie care să se verifice înainte de scriere.
 */
export function availableStatusActions(
  order: StatusOrderState,
  canDo: (permission: CrmAction) => boolean,
): StatusActionDefinition[] {
  if (order.hasSheet && order.legacyStatus === null) return [];
  return STATUS_ACTIONS.map((action) => STATUS_ACTION_DEFINITIONS[action]).filter(
    (definition) => checkTransition(order.status, order.legacyStatus, definition.action).ok && canDo(definition.permission),
  );
}

/* ------------------------------------------------------------------------------------------------
 * Cele trei statusuri derivate (numai citire)
 * ---------------------------------------------------------------------------------------------- */

export interface DerivedStatuses {
  /** Statusul comenzii: Precomandă / În așteptare / Nu a răspuns / Anulată / Confirmată. */
  order: string;
  /** Statusul livrării: Nepredată / Predată curierului / Returnată fizic / Schimb returnat. */
  delivery: string;
  /** Statusul plății; `null` când contul nu are `payment.view` (coloana și rândul nu se arată). */
  payment: string | null;
}

const UNKNOWN_STATUS = "—";

const ORDER_STATUS_LABELS: ReadonlyMap<string, string> = new Map([
  ["pre_order", "Precomandă"],
  ["pending_approval", "Precomandă"],
  ["approved", "Precomandă"],
  ["on_hold", "În așteptare"],
  ["no_answer", "Nu a răspuns"],
  ["cancelled", "Anulată"],
  ["handed_to_courier_legacy", "Confirmată"],
  ["refused_legacy", "Confirmată"],
  ["exchange_returned_legacy", "Confirmată"],
]);

const DELIVERY_STATUS_LABELS: ReadonlyMap<string, string> = new Map([
  ["pre_order", "Nepredată"],
  ["pending_approval", "Nepredată"],
  ["approved", "Nepredată"],
  ["on_hold", "Nepredată"],
  ["no_answer", "Nepredată"],
  ["cancelled", "Nepredată"],
  ["handed_to_courier_legacy", "Predată curierului"],
  ["refused_legacy", "Returnată fizic"],
  ["exchange_returned_legacy", "Schimb returnat"],
]);

function derivePaymentStatus(status: string, paymentMatched: boolean): string {
  if (paymentMatched) return "Încasată";
  if (status === "handed_to_courier_legacy") return "Fără încasare asociată";
  if (status === "refused_legacy" || status === "exchange_returned_legacy" || status === "cancelled") return "Nu se încasează";
  return UNKNOWN_STATUS;
}

/**
 * Statusurile afișate separat în fișă și în listă. `paymentMatched` e `true` dacă există un `payment_matches` potrivit
 * (`status = 'matched'`), `false` dacă nu există, și `null` când contul nu are dreptul `payment.view` (plata nu se citește).
 */
export function deriveOrderStatuses(input: { status: string; paymentMatched: boolean | null }): DerivedStatuses {
  return {
    order: ORDER_STATUS_LABELS.get(input.status) ?? UNKNOWN_STATUS,
    delivery: DELIVERY_STATUS_LABELS.get(input.status) ?? UNKNOWN_STATUS,
    payment: input.paymentMatched === null ? null : derivePaymentStatus(input.status, input.paymentMatched),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Coada de scriere în foaie: stări, coduri, texte
 * ---------------------------------------------------------------------------------------------- */

export const STATUS_WRITE_STATES = ["pending", "writing", "written", "conflict", "needs_operator"] as const;
export type StatusWriteState = (typeof STATUS_WRITE_STATES)[number];

/** `audit_log.action` al unei schimbări de status (entity_type = 'order'; fără date personale). */
export const CRM_STATUS_AUDIT_ACTION = "crm_order_status_changed";

/** Codurile din `exceptions` ale scrierii statusului în foaie. Fără date personale în `details`. */
export const CRM_STATUS_EXCEPTION_CODES = {
  /** Valoarea din foaie diferă de cea așteptată: nu s-a scris nimic, comanda rămâne cu statusul din CRM. */
  sheetConflict: "crm_status_sheet_conflict",
  /** Scrierea a eșuat de 5 ori (sau rândul comenzii nu s-a găsit în foaie): se rezolvă de om. */
  sheetWriteExhausted: "crm_status_sheet_write_exhausted",
} as const;

/** Începutul codului păstrat în `last_error` la un conflict: `sheet_status_conflict:<valoarea din foaie>`. */
export const STATUS_CONFLICT_ERROR_PREFIX = "sheet_status_conflict:";

/** Valoarea din foaie păstrată într-un conflict: fără caractere de control, spațiile strânse, cel mult 60 de caractere. */
export function sanitizeSheetStatus(value: string): string {
  return [...value.replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim()].slice(0, 60).join("");
}

/** Valoarea din foaie dintr-un `last_error` de conflict; `null` dacă eroarea nu e un conflict. */
export function sheetStatusFromConflictError(lastError: string | null): string | null {
  return lastError !== null && lastError.startsWith(STATUS_CONFLICT_ERROR_PREFIX)
    ? lastError.slice(STATUS_CONFLICT_ERROR_PREFIX.length)
    : null;
}

export interface StatusSyncDescription {
  state: StatusWriteState;
  /** Valoarea din foaie la conflict (`null` dacă nu e știută). */
  sheetStatus: string | null;
  /** Statusul din CRM (`orders.legacy_status`), cel care nu s-a putut scrie. */
  crmStatus: string;
}

/** Starea sincronizării cu foaia, în cuvintele din ecran. */
export function describeStatusSync(sync: StatusSyncDescription): string {
  switch (sync.state) {
    case "written":
      return "Scris în foaie";
    case "pending":
    case "writing":
      return "Se scrie în foaie";
    case "conflict":
      return `Conflict cu foaia: Statusul din foaie (${sync.sheetStatus === null || sync.sheetStatus === "" ? "gol" : sync.sheetStatus}) diferă de cel din CRM (${sync.crmStatus})`;
    case "needs_operator":
      return "Necesită operator";
  }
}
