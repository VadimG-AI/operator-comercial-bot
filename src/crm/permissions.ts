/**
 * Matricea rolurilor CRM: sursa unică a drepturilor (B05, pasul 1).
 * Decizia proprietarului: `knowledge/DECISIONS.md`, „Matricea rolurilor CRM-ului propriu” (15.11.2026).
 *
 * Orice rută sau serviciu CRM întreabă `can(...)`; nimeni nu verifică direct numele rolului.
 * Verificarea e fail-closed: acțiune necunoscută, rol necunoscut, cont inactiv sau pagină
 * nepotrivită înseamnă `false`.
 */

export const CRM_ROLES = [
  "owner",
  "operator",
  "caller",
  "logistics",
  "content",
  "accounting",
] as const;
export type CrmRole = (typeof CRM_ROLES)[number];

/** Aceleași valori ca `orders.page` din Data Core (`aiOrderDraft.ts`, `shopify/mapOrder.ts`, importul CRM): `Skin Look` și `Online`. */
export const CRM_PAGES = ["Skin Look", "Online"] as const;
export type CrmPage = (typeof CRM_PAGES)[number];

/** Identitatea unui cont autentificat, așa cum stă în sesiune (fără parolă, fără hash). */
export type CrmSessionUser = {
  id: string;
  username: string;
  role: CrmRole;
  page: CrmPage | null;
};

/**
 * `id`-ul ownerului definit în env (OWNER_USERNAME / OWNER_PASSWORD_HASH). Nu are rând în `crm_users`,
 * deci nu e un UUID și nu poate fi confundat cu un cont din baza de date.
 */
export const ENV_OWNER_ID = "env-owner";

/**
 * Toate acțiunile cunoscute. ID-ul comenzii nu are acțiune de editare: nimeni nu îl modifică
 * (nici ownerul), îl pune sistemul.
 */
export const CRM_ACTIONS = [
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
] as const;
export type CrmAction = (typeof CRM_ACTIONS)[number];

/**
 * Drepturile fiecărui rol. Tipul `CrmAction` din `Set<CrmAction>` face ca o acțiune scrisă greșit
 * aici să nu compileze. Harta e `Map<string, ...>`, ca un rol sau o acțiune venite de la utilizator
 * (de ex. „constructor”) să nu găsească proprietăți moștenite de la `Object`.
 */
const ROLE_ACTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map<CrmRole, ReadonlySet<CrmAction>>([
  // Proprietarul: tot.
  ["owner", new Set<CrmAction>(CRM_ACTIONS)],
  // Operatorul (Manager pe Skin, Diana pe Online): comenzi și clienți, numai pe pagina lui.
  [
    "operator",
    new Set<CrmAction>([
      "order.create",
      "order.edit",
      "order.confirm",
      "order.cancel",
      "order.call_result",
      "order.view",
      "order.view_phone",
      "customer.search_phone",
      "delivery.set_courier",
    ]),
  ],
  // Apeluri (Operator): comenzi noi pentru reactivare și rezultatul apelului, pe ambele pagini.
  [
    "caller",
    new Set<CrmAction>([
      "order.create",
      "order.call_result",
      "order.confirm",
      "order.cancel",
      "order.view",
      "order.view_phone",
      "customer.search_phone",
    ]),
  ],
  // Logistică (Victor): predarea la curier, curierul, „Returnat fizic”, schimbul; ambele pagini.
  [
    "logistics",
    new Set<CrmAction>([
      "order.view",
      "order.view_phone",
      "delivery.handover",
      "delivery.set_courier",
      "delivery.returned_physically",
      "delivery.exchange",
    ]),
  ],
  // Conținut (Doina): doar citire, fără telefoane.
  ["content", new Set<CrmAction>(["order.view"])],
  // Contabilitate: citirea plăților și exporturile, raportul pentru casare.
  [
    "accounting",
    new Set<CrmAction>(["order.view", "payment.view", "report.accounting_writeoff", "export.csv"]),
  ],
]);
// Nimeni în afară de owner: `payment.edit`, `catalog.edit_prices`, `users.manage`, `audit.view`.

/** Rolurile legate de o singură pagină: dreptul lor se aplică numai pe pagina contului. */
const PAGE_SCOPED_ROLES: ReadonlySet<string> = new Set(["operator"]);

/** Acțiunile care trec peste pagina operatorului: căutarea clientului după telefon merge pe ambele pagini. */
const CROSS_PAGE_ACTIONS: ReadonlySet<string> = new Set(["customer.search_phone"]);

/** Forma numelui de cont; aceeași regulă ca CHECK-ul din migrarea 030 (litere mici, cifre, `.`, `_`, `-`, 3–50). */
export const CRM_USERNAME_PATTERN = /^[a-z0-9._-]{3,50}$/;

/** Numele tastat de om ajunge la forma salvată: fără spații la capete, cu litere mici. */
export function normalizeCrmUsername(value: string): string {
  return value.trim().toLowerCase();
}

export function isCrmRole(value: unknown): value is CrmRole {
  return typeof value === "string" && (CRM_ROLES as readonly string[]).includes(value);
}

export function isCrmPage(value: unknown): value is CrmPage {
  return typeof value === "string" && (CRM_PAGES as readonly string[]).includes(value);
}

/** Contul pentru care se verifică dreptul. `active` trebuie să fie exact `true`; altfel nu are drepturi. */
export type CrmPermissionUser = {
  role: string;
  page: string | null;
  active: boolean;
};

export type CrmPermissionContext = {
  /** Pagina resursei (comanda, clientul) asupra căreia se acționează. */
  page?: CrmPage;
};

/**
 * Poate `user` să facă `action`?
 *
 * Operatorul are drepturile lui numai când `ctx.page` este chiar pagina lui; fără `ctx.page`
 * dreptul se refuză (excepție: `customer.search_phone`, care merge pe ambele pagini).
 * Celelalte roluri lucrează pe ambele pagini.
 */
export function can(user: CrmPermissionUser, action: string, ctx?: CrmPermissionContext): boolean {
  if (user.active !== true) return false;
  const allowed = ROLE_ACTIONS.get(user.role);
  if (allowed === undefined || !allowed.has(action)) return false;
  if (!PAGE_SCOPED_ROLES.has(user.role) || CROSS_PAGE_ACTIONS.has(action)) return true;
  return isCrmPage(user.page) && ctx?.page === user.page;
}

/** Acțiunile permise contului pe propria pagină, în ordinea din `CRM_ACTIONS` (pentru `/crm/me`). */
export function listAllowedActions(user: CrmPermissionUser): CrmAction[] {
  const ctx: CrmPermissionContext = isCrmPage(user.page) ? { page: user.page } : {};
  return CRM_ACTIONS.filter((action) => can(user, action, ctx));
}
