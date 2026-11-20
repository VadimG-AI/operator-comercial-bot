/**
 * B05 pas 5: serviciul care schimbă statusul unei comenzi din CRM. Planul:
 * docs/superpowers/plans/2026-11-16-b05-step5-statuses.md.
 *
 * Într-o tranzacție, cu `SELECT ... FOR UPDATE` pe comandă: se verifică dreptul (`can(...)` cu pagina comenzii) și tranziția
 * (`orderStatusActions.ts`), apoi se actualizează `orders.status` și `orders.legacy_status` (triggerul existent scrie
 * `order_status_events`), se scrie `audit_log` (`crm_order_status_changed`, fără date personale) și se pune schimbarea în coada
 * `crm_status_sheet_writes`. Serviciul NU atinge nicio foaie Google: API-ul nu are internet, iar scrierea în coloana `Statut`
 * o face bucla `crm:import --loop` (`crmStatusSheetSync.ts`).
 *
 * Idempotența: cheia din formular (`idempotencyKey`) se combină cu comanda și contul într-un SHA-256 și se păstrează în
 * `audit_log` (jurnalul fiecărei schimbări acceptate) și, la schimbarea care a creat rândul, în `crm_status_sheet_writes`.
 * Retrimiterea găsește schimbarea și întoarce același rezultat; nu se aplică a doua oară.
 *
 * O singură schimbare activă (`pending` sau `writing`) pe comandă: o a doua schimbare înainte de scriere actualizează
 * intenția rândului (`to_legacy_status`) dacă acesta e încă `pending` și coincide cu statusul din CRM; altfel e refuzată
 * („așteaptă sincronizarea”). Cât timp o comandă are un conflict cu foaia, schimbările noi sunt refuzate.
 */
import { createHash } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { lookupKey } from "../import/crmSheetRows.js";
import { IDEMPOTENCY_KEY_PATTERN } from "./crmFormConstants.js";
import { canOnOrderPage } from "./crmOrderQueries.js";
import type { CrmOrderUser } from "./orderCreation.js";
import {
  CRM_STATUS_AUDIT_ACTION,
  STATUS_ACTION_DEFINITIONS,
  checkTransition,
  isStatusAction,
  type StatusAction,
  type StatusActionDefinition,
  type StatusWriteState,
} from "./orderStatusActions.js";
import { isCrmPage, type CrmPage } from "./permissions.js";

export type CrmStatusErrorKind = "invalid" | "forbidden" | "not_found" | "refused" | "sheet_not_configured";

/** De ce a fost refuzată o schimbare care altfel era cerută corect. */
export type CrmStatusRefusal = "same_status" | "not_allowed" | "no_sheet_status" | "sync_pending" | "sync_conflict";

export class CrmStatusError extends Error {
  readonly kind: CrmStatusErrorKind;
  /** Numai la `refused`. */
  readonly reason: CrmStatusRefusal | null;
  /** Numai la `invalid`: câmpul cererii care nu e bun. */
  readonly field: string | null;

  constructor(kind: CrmStatusErrorKind, message: string, options: { reason?: CrmStatusRefusal; field?: string } = {}) {
    super(message);
    this.name = "CrmStatusError";
    this.kind = kind;
    this.reason = options.reason ?? null;
    this.field = options.field ?? null;
  }
}

export interface ChangeStatusDependencies {
  pool: Pool;
  /** Foaia paginii e configurată (are ID-ul foii): fără ea schimbarea nu s-ar putea scrie niciodată. */
  sheetConfigured(page: CrmPage): boolean;
}

export interface ChangeStatusResult {
  /** Fals când aceeași cheie a făcut deja schimbarea (retrimitere): nimic nou. */
  changed: boolean;
  orderId: string;
  action: StatusAction;
  /** `orders.status` setat de schimbare. */
  status: string;
  /** Valoarea din foaie (`orders.legacy_status`) setată de schimbare. */
  legacyStatus: string;
  statusLabel: string;
  /** Starea rândului din coadă; `null` la comenzile fără pagină (nu au foaie). */
  sync: { state: StatusWriteState } | null;
  /** Mesajul pentru operator. */
  message: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Cheia păstrată pentru o cerere: legată de comandă și de cont, ca două conturi sau două comenzi să nu se ciocnească. */
export function deriveStatusIdempotencyKey(orderId: string, userId: string, clientKey: string): string {
  return createHash("sha256").update(`crm_status:${orderId}:${userId}:${clientKey}`, "utf8").digest("hex");
}

function parseRequest(body: unknown): { action: StatusAction; idempotencyKey: string } {
  const record = isRecord(body) ? body : {};
  if (!isStatusAction(record.action)) {
    throw new CrmStatusError("invalid", "Alege o acțiune de status din listă.", { field: "action" });
  }
  const idempotencyKey = typeof record.idempotencyKey === "string" ? record.idempotencyKey.trim() : "";
  if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    throw new CrmStatusError("invalid", "Cheia cererii lipsește sau e invalidă; reîncarcă pagina.", { field: "idempotencyKey" });
  }
  return { action: record.action, idempotencyKey };
}

/* ------------------------------------------------------------------------------------------------
 * Texte pentru operator
 * ---------------------------------------------------------------------------------------------- */

const REFUSAL_MESSAGES: Readonly<Record<CrmStatusRefusal, (label: string) => string>> = {
  same_status: (label) => `Comanda este deja în statusul „${label}”.`,
  not_allowed: (label) => `Din statusul curent al comenzii nu se poate trece la „${label}”.`,
  no_sheet_status: () =>
    "Comanda nu are încă un status în foaia CRM (nu e legată de un rând din foaie), deci statusul nu se poate schimba din CRM.",
  sync_pending: () =>
    "Schimbarea anterioară de status se scrie acum în foaie; așteaptă sincronizarea (cam un minut) și încearcă din nou.",
  sync_conflict: () =>
    "Statusul din foaie diferă de cel din CRM (conflict nerezolvat); schimbarea de status nu e posibilă până când ownerul rezolvă conflictul.",
};

function refused(reason: CrmStatusRefusal, label: string): CrmStatusError {
  return new CrmStatusError("refused", REFUSAL_MESSAGES[reason](label), { reason });
}

/** Mesajul după o schimbare, după starea scrierii în foaie (`null` = comanda nu are pagină, deci nu are foaie). */
export function describeStatusChange(label: string, page: CrmPage | null, state: StatusWriteState | null): string {
  if (page === null || state === null) {
    return `Statusul a fost schimbat în „${label}”. Comanda nu are pagină CRM, deci nu se scrie în foaie.`;
  }
  switch (state) {
    case "written":
      return `Statusul a fost schimbat în „${label}” și scris în foaia CRM ${page}.`;
    case "conflict":
      return `Statusul a fost schimbat în „${label}” în CRM, dar foaia CRM ${page} are altă valoare (conflict); nu s-a scris nimic în foaie.`;
    case "needs_operator":
      return `Statusul a fost schimbat în „${label}” în CRM, dar scrierea în foaia CRM ${page} necesită un operator.`;
    case "pending":
    case "writing":
      return `Statusul a fost schimbat în „${label}”. Se scrie în foaia CRM ${page} în ~1 minut.`;
  }
}

function sheetNotConfiguredMessage(page: CrmPage): string {
  const variable = page === "Skin Look" ? "CRM_SKIN_SHEET_ID" : "CRM_ONLINE_SHEET_ID";
  return `Foaia CRM pentru pagina ${page} nu este configurată (lipsește ${variable} sau GOOGLE_SERVICE_ACCOUNT_FILE). Statusul nu a fost schimbat.`;
}

/* ------------------------------------------------------------------------------------------------
 * Serviciul
 * ---------------------------------------------------------------------------------------------- */

type OrderRow = { id: string; status: string; legacy_status: string | null; page: string | null };
type ActiveWriteRow = { id: string; status: string; to_legacy_status: string };

/** Schimbarea deja salvată pentru această cheie (din jurnalul de audit), dacă există. */
async function findReplay(client: PoolClient, order: OrderRow, page: CrmPage | null, key: string): Promise<ChangeStatusResult | null> {
  const found = await client.query<{ details: Record<string, unknown> }>(
    `SELECT details FROM audit_log
     WHERE entity_type = 'order' AND entity_id = $1 AND action = $2 AND details ->> 'idempotencyKey' = $3
     LIMIT 1`,
    [order.id, CRM_STATUS_AUDIT_ACTION, key],
  );
  const details = found.rows[0]?.details;
  if (details === undefined || !isStatusAction(details.action)) return null;
  const definition = STATUS_ACTION_DEFINITIONS[details.action];
  const queueId = typeof details.queueId === "string" ? details.queueId : null;
  let state: StatusWriteState | null = null;
  if (queueId !== null) {
    const row = await client.query<{ status: StatusWriteState }>("SELECT status FROM crm_status_sheet_writes WHERE id = $1::uuid", [queueId]);
    state = row.rows[0]?.status ?? null;
  }
  return {
    changed: false,
    orderId: order.id,
    action: definition.action,
    status: definition.orderStatus,
    legacyStatus: definition.sheetValue,
    statusLabel: definition.label,
    sync: state === null ? null : { state },
    message: `Această schimbare era deja salvată; nu s-a făcut a doua oară. ${describeStatusChange(definition.label, page, state)}`,
  };
}

async function apply(
  client: PoolClient,
  deps: ChangeStatusDependencies,
  user: CrmOrderUser,
  orderId: string,
  request: { action: StatusAction; idempotencyKey: string },
  definition: StatusActionDefinition,
): Promise<ChangeStatusResult> {
  const found = await client.query<OrderRow>(
    // Un status gol din foaie nu e un status: se tratează ca lipsă, ca CHECK-ul cozii să nu fie încălcat.
    "SELECT id, status, NULLIF(btrim(legacy_status), '') AS legacy_status, page FROM orders WHERE id = $1::uuid FOR UPDATE",
    [orderId],
  );
  const order = found.rows[0];
  if (order === undefined) throw new CrmStatusError("not_found", "Comanda nu a fost găsită.");
  const page = isCrmPage(order.page) ? order.page : null;

  // Dreptul se verifică întâi, cu pagina comenzii: un refuz de drept nu dezvăluie nimic despre starea comenzii.
  if (!canOnOrderPage(user, definition.permission, page)) {
    throw new CrmStatusError("forbidden", "Nu ai dreptul să schimbi statusul acestei comenzi.");
  }

  const key = deriveStatusIdempotencyKey(order.id, user.id, request.idempotencyKey);
  const replay = await findReplay(client, order, page, key);
  if (replay !== null) return replay;

  if (page !== null && !deps.sheetConfigured(page)) {
    throw new CrmStatusError("sheet_not_configured", sheetNotConfiguredMessage(page));
  }

  const check = checkTransition(order.status, order.legacy_status, request.action);
  if (!check.ok) throw refused(check.reason, definition.label);

  let queueId: string | null = null;
  let merged = false;
  let state: StatusWriteState | null = null;
  if (page !== null) {
    // Comanda are o foaie: valoarea ei din foaie trebuie să fie cunoscută, ca scrierea s-o poată verifica.
    if (order.legacy_status === null) throw refused("no_sheet_status", definition.label);

    const conflict = await client.query("SELECT 1 FROM crm_status_sheet_writes WHERE order_id = $1::uuid AND status = 'conflict' LIMIT 1", [order.id]);
    if (conflict.rows.length > 0) throw refused("sync_conflict", definition.label);

    const active = await client.query<ActiveWriteRow>(
      `SELECT id, status, to_legacy_status FROM crm_status_sheet_writes
       WHERE order_id = $1::uuid AND status IN ('pending', 'writing')
       FOR UPDATE`,
      [order.id],
    );
    const current = active.rows[0];
    if (current !== undefined) {
      // O schimbare încă nescrisă: se actualizează intenția ei, dar numai dacă e coerentă cu statusul din CRM.
      if (current.status !== "pending" || lookupKey(current.to_legacy_status) !== lookupKey(order.legacy_status)) {
        throw refused("sync_pending", definition.label);
      }
      const updated = await client.query(
        `UPDATE crm_status_sheet_writes
         SET to_legacy_status = $2, actor_id = $3, updated_at = now()
         WHERE id = $1::uuid AND status = 'pending'`,
        [current.id, definition.sheetValue, user.id],
      );
      if (updated.rowCount !== 1) throw refused("sync_pending", definition.label);
      queueId = current.id;
      merged = true;
    } else {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO crm_status_sheet_writes (order_id, page, from_legacy_status, to_legacy_status, actor_id, idempotency_key)
         VALUES ($1::uuid, $2, $3, $4, $5, $6)
         RETURNING id`,
        [order.id, page, order.legacy_status, definition.sheetValue, user.id, key],
      );
      queueId = inserted.rows[0]?.id ?? null;
      if (queueId === null) throw new Error("crm_status_write_insert_returned_no_id");
    }
    state = "pending";
  }

  await client.query("UPDATE orders SET status = $2, legacy_status = $3, updated_at = now() WHERE id = $1::uuid", [
    order.id,
    definition.orderStatus,
    definition.sheetValue,
  ]);
  // Fără date personale: numai acțiunea, statusurile, rolul, pagina și cheia derivată (un hash, nu cheia din formular).
  await client.query(
    `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, details)
     VALUES ('human', $1, $2, 'order', $3, $4::jsonb)`,
    [
      user.username,
      CRM_STATUS_AUDIT_ACTION,
      order.id,
      JSON.stringify({
        action: definition.action,
        fromStatus: order.status,
        toStatus: definition.orderStatus,
        fromSheetStatus: order.legacy_status,
        toSheetStatus: definition.sheetValue,
        role: user.role,
        page,
        merged,
        queueId,
        idempotencyKey: key,
      }),
    ],
  );

  return {
    changed: true,
    orderId: order.id,
    action: definition.action,
    status: definition.orderStatus,
    legacyStatus: definition.sheetValue,
    statusLabel: definition.label,
    sync: state === null ? null : { state },
    message: describeStatusChange(definition.label, page, state),
  };
}

/**
 * Schimbă statusul comenzii `orderId` cu acțiunea din `body` (`{ action, idempotencyKey }`). Aruncă `CrmStatusError`:
 * `invalid` (cerere greșită), `not_found`, `forbidden`, `refused` (tranziție nepermisă, „deja în acest status”, schimbare
 * în curs de scriere sau conflict cu foaia) sau `sheet_not_configured`. Orice altă eroare (baza de date) iese ca atare.
 */
export async function changeOrderStatus(
  deps: ChangeStatusDependencies,
  user: CrmOrderUser,
  orderId: string,
  body: unknown,
): Promise<ChangeStatusResult> {
  const request = parseRequest(body);
  if (!UUID_PATTERN.test(orderId)) throw new CrmStatusError("not_found", "Comanda nu a fost găsită.");
  const definition = STATUS_ACTION_DEFINITIONS[request.action];

  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const result = await apply(client, deps, user, orderId.toLowerCase(), request, definition);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
