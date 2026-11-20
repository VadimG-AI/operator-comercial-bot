/**
 * B05 pas 2: scrierea comenzilor din cele două CRM-uri în Data Core.
 *
 * Fiecare comandă are propria tranzacție, cu advisory lock pe ID (ca în `legacyOrderImport.ts`), deci o
 * eroare la o comandă nu oprește restul. Rularea repetată sincronizează: ID nou = inserare (sau legare de
 * comanda AI existentă), aceeași amprentă = sărit, amprentă diferită = actualizare în aceeași tranzacție.
 * Un ID care a dispărut din foaie nu se șterge; primește excepția `crm_import_missing_in_source`.
 *
 * Comenzile scrise de vânzătorul AI au `External key` în foaie. Dacă ea corespunde unei comenzi din Data Core,
 * rândul CRM se leagă de acea comandă (rând în `legacy_import_records`), nu se creează o a doua comandă.
 * Comanda AI își păstrează `source`, `source_order_id` și `created_by_type`.
 *
 * B05 pas 5: o comandă cu o schimbare de status din CRM încă nescrisă în foaie (`crm_status_sheet_writes`: `pending`,
 * `writing`, `conflict`) își păstrează `status` și `legacy_status`; restul câmpurilor se importă normal, iar cazul e numărat
 * (`statusKept`). După `written` foaia are aceeași valoare și nu mai e diferență.
 *
 * `dryRun` rulează aceeași logică într-o tranzacție `READ ONLY`: baza refuză orice scriere.
 */
import type { Pool, PoolClient } from "pg";

import {
  CRM_DEFINITIONS,
  CRM_EXCEPTION_CODES,
  parseExternalKeyForm,
  type CrmKey,
  type CrmOrder,
  type CrmOrderException,
  type CrmOrderLine,
  type CrmSheetParse,
} from "./crmSheetRows.js";

export type CrmOrderAction = "imported" | "linked" | "updated" | "skipped" | "error";

export interface CrmOrderOutcome {
  /** ID-ul din foaie (S… / D…): fără date personale. */
  id: string;
  action: CrmOrderAction;
  /** Codurile de excepție constatate la comandă în rularea aceasta. */
  exceptions: string[];
  /**
   * La `updated` și `linked`: numele câmpurilor schimbate (`source_row` = s-a schimbat doar un rând sursă care
   * nu se păstrează în câmpuri).
   */
  changedFields: string[];
  /** La `error`: cod tehnic al erorii, fără mesaj (mesajele PostgreSQL pot purta valori din rând). */
  errorCode: string | null;
  /**
   * B05 pas 5: adevărat când foaia avea alt status decât CRM-ul, dar comanda are o schimbare de status în coadă
   * (`pending`, `writing` sau `conflict`): statusul din CRM s-a păstrat, restul câmpurilor s-au importat normal.
   */
  statusKept: boolean;
}

export interface CrmImportResult {
  crm: CrmKey;
  dryRun: boolean;
  /** Comenzi noi create în Data Core. */
  imported: number;
  /** Rânduri CRM legate de o comandă existentă (comanda AI), fără comandă nouă. */
  linked: number;
  updated: number;
  skipped: number;
  rejected: number;
  errored: number;
  /** Comenzi (dintre cele actualizate sau legate) care și-au păstrat statusul din CRM, cu schimbarea în coadă pentru foaie. */
  statusKept: number;
  outcomes: CrmOrderOutcome[];
  /** ID-urile din Data Core care nu mai apar în foaie. */
  missingInSource: string[];
  /** Câte comenzi au primit fiecare cod de excepție în rularea aceasta. */
  exceptionCounts: Record<string, number>;
}

export interface CrmImportOptions {
  /** Nu scrie nimic: spune ce s-ar întâmpla. */
  dryRun: boolean;
}

type ExistingRecord = { order_id: string; source_fingerprint: string };

type OrderSnapshot = {
  status: string;
  legacy_status: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  delivery_address: string | null;
  channel: string;
  courier: string | null;
  courier_raw: string | null;
  page: string | null;
  page_raw: string | null;
  contact_id: string | null;
  occurred_on: string;
};

export type LineSnapshot = {
  id: string;
  line_no: number | null;
  sku: string;
  product_name: string;
  variant: string | null;
  source_code: string | null;
  quantity: number;
  unit_price: string;
};

/**
 * Ce se întâmplă cu liniile unei comenzi existente:
 *  - `same`: aceleași linii, numerotate și cu sursa la locul lor;
 *  - `metadata`: aceleași linii (SKU, nume, variantă, cantitate, preț), dar lipsește numărul de linie sau sursa
 *    (liniile scrise de vânzătorul AI); se completează pe loc, ca `offer_total` să rămână;
 *  - `replace`: conținutul s-a schimbat; liniile se înlocuiesc.
 */
export type LinePlan =
  | { kind: "same" }
  | { kind: "metadata"; assignments: Array<{ id: string; lineNo: number; sourceCode: string | null }> }
  | { kind: "replace" };

const PHONE_INVALID_SQLSTATE = "22023";

const NO_CONTACT_YET = "(contact nou)";

/** Comenzile deja create de acest import nu se caută după `External key`. */
const CRM_SOURCES: string[] = Object.values(CRM_DEFINITIONS).map((definition) => definition.source);

/** Cod tehnic al unei erori, fără mesajul ei: erorile PostgreSQL pot purta valori din rând. */
function describeError(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const { code, constraint } = error as { code?: unknown; constraint?: unknown };
    const parts = [code, constraint].filter(
      (part): part is string => typeof part === "string" && part !== "",
    );
    if (parts.length > 0) return parts.join(":");
  }
  return error instanceof Error ? error.name : "unknown";
}

/** Anulează tranzacția curentă; întoarce false dacă nici anularea nu a reușit (conexiunea nu mai e sigură). */
async function rollbackQuietly(client: PoolClient): Promise<boolean> {
  try {
    await client.query("ROLLBACK");
    return true;
  } catch {
    return false;
  }
}

async function lockKey(client: PoolClient, key: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
}

/** Telefonul normalizat de funcția din baza de date; null dacă lipsește sau funcția îl respinge. */
async function normalizePhone(client: PoolClient, phone: string | null): Promise<string | null> {
  if (phone === null) return null;
  await client.query("SAVEPOINT crm_phone");
  try {
    const result = await client.query<{ normalized: string | null }>(
      "SELECT normalize_md_contact_phone($1) AS normalized",
      [phone],
    );
    await client.query("RELEASE SAVEPOINT crm_phone");
    return result.rows[0]?.normalized ?? null;
  } catch (error) {
    if ((error as { code?: unknown }).code !== PHONE_INVALID_SQLSTATE) throw error;
    await client.query("ROLLBACK TO SAVEPOINT crm_phone");
    return null;
  }
}

async function findContactId(client: PoolClient, normalizedPhone: string): Promise<string | null> {
  const found = await client.query<{ id: string }>(
    `SELECT id FROM contacts
     WHERE phone_normalized = $1
     ORDER BY created_at, id
     LIMIT 1`,
    [normalizedPhone],
  );
  return found.rows[0]?.id ?? null;
}

/** Contact după telefon, ca în `legacyOrderImport.ts`; cheia lock-ului e telefonul normalizat, ca la `contactRepository`. */
async function findOrCreateContact(
  client: PoolClient,
  order: CrmOrder,
  normalizedPhone: string,
): Promise<string> {
  await lockKey(client, `contact-phone:${normalizedPhone}`);
  const existing = await findContactId(client, normalizedPhone);
  if (existing !== null) return existing;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO contacts (display_name, phone) VALUES ($1, $2) RETURNING id`,
    [order.customerName, order.customerPhone],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("contact_insert_returned_no_id");
  return id;
}

/** Codurile `crm_import_*` nu intră în indexul unic al codurilor `legacy_*`, deci evitarea dublurilor se face aici. */
async function raiseException(
  client: PoolClient,
  orderId: string,
  exception: CrmOrderException,
): Promise<void> {
  await client.query(
    `INSERT INTO exceptions (order_id, code, details)
     SELECT $1::uuid, $2::text, $3::text
     WHERE NOT EXISTS (
       SELECT 1 FROM exceptions
       WHERE order_id = $1::uuid AND code = $2::text AND status = 'open'
     )`,
    [orderId, exception.code, exception.details],
  );
}

async function insertLine(client: PoolClient, orderId: string, line: CrmOrderLine): Promise<void> {
  await client.query(
    `INSERT INTO order_lines
       (order_id, line_no, sku, product_name, quantity, unit_price, variant, source_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      orderId,
      line.lineNo,
      line.sku,
      line.productName,
      line.quantity,
      line.unitPrice,
      line.variant,
      line.sourceCode,
    ],
  );
}

async function insertRecord(client: PoolClient, orderId: string, order: CrmOrder): Promise<void> {
  await client.query(
    `INSERT INTO legacy_import_records
       (source, source_order_id, order_id, source_fingerprint, raw)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [order.source, order.id, orderId, order.fingerprint, JSON.stringify(order.raw)],
  );
}

async function insertOrder(
  client: PoolClient,
  order: CrmOrder,
  contactId: string | null,
): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, status, customer_name, customer_phone,
        delivery_address, page, channel, created_by_type, occurred_at,
        contact_id, legacy_status, courier, courier_raw, page_raw)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'legacy',
             ($9::date)::timestamp AT TIME ZONE 'Europe/Chisinau',
             $10, $11, $12, $13, $14)
     RETURNING id`,
    [
      order.source,
      order.id,
      order.status,
      order.customerName,
      order.customerPhone,
      order.deliveryAddress,
      order.page,
      order.channel,
      order.occurredOn,
      contactId,
      order.legacyStatus,
      order.courier,
      order.courierRaw,
      order.pageRaw,
    ],
  );
  const orderId = inserted.rows[0]?.id;
  if (orderId === undefined) throw new Error("order_insert_returned_no_id");
  for (const line of order.lines) await insertLine(client, orderId, line);
  await insertRecord(client, orderId, order);
  return orderId;
}

async function loadSnapshot(
  client: PoolClient,
  orderId: string,
  lockRow: boolean,
): Promise<{ order: OrderSnapshot; lines: LineSnapshot[] }> {
  const orderResult = await client.query<OrderSnapshot>(
    `SELECT status, legacy_status, customer_name, customer_phone, delivery_address,
            channel, courier, courier_raw, page, page_raw, contact_id,
            to_char(occurred_at AT TIME ZONE 'Europe/Chisinau', 'YYYY-MM-DD') AS occurred_on
     FROM orders WHERE id = $1${lockRow ? " FOR UPDATE" : ""}`,
    [orderId],
  );
  const order = orderResult.rows[0];
  if (order === undefined) throw new Error("order_missing_for_import_record");
  const lines = await client.query<LineSnapshot>(
    `SELECT id, line_no, sku, product_name, variant, source_code, quantity,
            unit_price::text AS unit_price
     FROM order_lines WHERE order_id = $1
     ORDER BY line_no NULLS LAST, created_at, id`,
    [orderId],
  );
  return { order, lines: lines.rows };
}

function sameMaterial(line: LineSnapshot, next: CrmOrderLine): boolean {
  return (
    line.sku === next.sku &&
    line.product_name === next.productName &&
    line.variant === next.variant &&
    line.quantity === next.quantity &&
    line.unit_price === next.unitPrice
  );
}

/**
 * Compară liniile din Data Core cu cele din foaie fără să țină cont de ordine: dacă fiecare linie din foaie
 * are una identică (SKU, nume, variantă, cantitate, preț) în Data Core, liniile nu se înlocuiesc. Așa o
 * comandă AI își păstrează `offer_total`, iar la ea se completează doar numărul liniei și sursa.
 */
export function planLines(before: readonly LineSnapshot[], order: CrmOrder): LinePlan {
  if (before.length !== order.lines.length) return { kind: "replace" };
  const remaining = [...before];
  const matched: Array<{ current: LineSnapshot; line: CrmOrderLine }> = [];
  for (const line of order.lines) {
    const index = remaining.findIndex((candidate) => sameMaterial(candidate, line));
    const current = index < 0 ? undefined : remaining.splice(index, 1)[0];
    if (current === undefined) return { kind: "replace" };
    matched.push({ current, line });
  }
  const unchanged = matched.every(
    ({ current, line }) => current.line_no === line.lineNo && current.source_code === line.sourceCode,
  );
  if (unchanged) return { kind: "same" };
  return {
    kind: "metadata",
    assignments: matched.map(({ current, line }) => ({
      id: current.id,
      lineNo: line.lineNo,
      sourceCode: line.sourceCode,
    })),
  };
}

async function applyLinePlan(
  client: PoolClient,
  orderId: string,
  order: CrmOrder,
  plan: LinePlan,
): Promise<void> {
  if (plan.kind === "same") return;
  if (plan.kind === "replace") {
    await client.query("DELETE FROM order_lines WHERE order_id = $1", [orderId]);
    for (const line of order.lines) await insertLine(client, orderId, line);
    return;
  }
  // Numerele de linie sunt unice pe comandă: se eliberează toate, apoi se atribuie cele din foaie.
  await client.query("UPDATE order_lines SET line_no = NULL WHERE order_id = $1", [orderId]);
  for (const assignment of plan.assignments) {
    await client.query("UPDATE order_lines SET line_no = $2, source_code = $3 WHERE id = $1", [
      assignment.id,
      assignment.lineNo,
      assignment.sourceCode,
    ]);
  }
}

/**
 * B05 pas 5: comanda are o schimbare de status făcută în CRM și încă nescrisă în foaie (`pending`, `writing`) sau în conflict
 * cu foaia (`conflict`)? Atunci importul nu-i schimbă `status` și `legacy_status`: valoarea din foaie e încă cea veche. După
 * `written` foaia are aceeași valoare, deci nu mai e nimic de păstrat; `needs_operator` nu protejează (foaia rămâne sursa).
 */
async function hasUnwrittenStatusChange(client: PoolClient, orderId: string): Promise<boolean> {
  const found = await client.query(
    `SELECT 1 FROM crm_status_sheet_writes
     WHERE order_id = $1 AND status IN ('pending', 'writing', 'conflict')
     LIMIT 1`,
    [orderId],
  );
  return found.rows.length > 0;
}

/** Numele coloanelor schimbate; nu conține valori, deci poate intra în `audit_log`. */
function changedFields(
  snapshot: { order: OrderSnapshot; lines: LineSnapshot[] },
  order: CrmOrder,
  nextContactId: string | null,
  linePlan: LinePlan,
  keepStatus: boolean,
): string[] {
  const before = snapshot.order;
  const fields: string[] = [];
  const compare = (field: string, previous: unknown, next: unknown): void => {
    if (previous !== next) fields.push(field);
  };
  if (!keepStatus) {
    compare("status", before.status, order.status);
    compare("legacy_status", before.legacy_status, order.legacyStatus);
  }
  compare("customer_name", before.customer_name, order.customerName);
  compare("customer_phone", before.customer_phone, order.customerPhone);
  compare("delivery_address", before.delivery_address, order.deliveryAddress);
  compare("channel", before.channel, order.channel);
  compare("courier", before.courier, order.courier);
  compare("courier_raw", before.courier_raw, order.courierRaw);
  compare("page", before.page, order.page);
  compare("page_raw", before.page_raw, order.pageRaw);
  compare("occurred_at", before.occurred_on, order.occurredOn);
  compare("contact_id", before.contact_id, nextContactId);
  if (linePlan.kind !== "same") fields.push("lines");
  return fields.length > 0 ? fields : ["source_row"];
}

/**
 * Câmpurile comenzii se aliniază cu foaia. `source`, `source_order_id` și `created_by_type` nu sunt în SET:
 * la o comandă AI legată rămân cele ale vânzătorului.
 * `status` e mereu în SET: triggerul existent scrie în `order_status_events` numai dacă valoarea s-a schimbat. Singura
 * excepție (B05 pas 5): `keepStatus`, când comanda are o schimbare de status în coadă pentru foaie; atunci `status` și
 * `legacy_status` rămân cele din CRM.
 * `occurred_at` se mută la miezul nopții din foaie numai dacă data (în Europe/Chisinau) e alta; altfel rămâne ora
 * exactă a comenzii (la comenzile AI).
 */
async function updateOrderRow(
  client: PoolClient,
  orderId: string,
  order: CrmOrder,
  contactId: string | null,
  keepStatus: boolean,
): Promise<void> {
  await client.query(
    `UPDATE orders
     SET status = CASE WHEN $14::boolean THEN status ELSE $2 END,
         legacy_status = CASE WHEN $14::boolean THEN legacy_status ELSE $3 END,
         customer_name = $4, customer_phone = $5,
         delivery_address = $6, page = $7, channel = $8,
         occurred_at = CASE
           WHEN to_char(occurred_at AT TIME ZONE 'Europe/Chisinau', 'YYYY-MM-DD') = $9 THEN occurred_at
           ELSE ($9::date)::timestamp AT TIME ZONE 'Europe/Chisinau'
         END,
         contact_id = $10, courier = $11, courier_raw = $12, page_raw = $13,
         updated_at = now()
     WHERE id = $1`,
    [
      orderId,
      order.status,
      order.legacyStatus,
      order.customerName,
      order.customerPhone,
      order.deliveryAddress,
      order.page,
      order.channel,
      order.occurredOn,
      contactId,
      order.courier,
      order.courierRaw,
      order.pageRaw,
      keepStatus,
    ],
  );
}

type ExternalKeyMatch =
  | { kind: "found"; orderId: string }
  | { kind: "unmatched"; details: string };

/**
 * `External key` → comanda existentă. Vânzătorul AI scrie `orders.source_order_id` sau, dacă lipsește,
 * `<source>:<orders.id>`. Numai o potrivire sigură leagă: nicio comandă, mai multe comenzi sau o comandă deja
 * legată de alt ID CRM înseamnă „nelegat”, iar rândul se importă ca comandă nouă, cu excepție.
 */
async function matchExternalKey(
  client: PoolClient,
  externalKey: string,
  lockRow: boolean,
  reserved: ReadonlySet<string>,
): Promise<ExternalKeyMatch> {
  const form = parseExternalKeyForm(externalKey);
  const candidates = await client.query<{ id: string }>(
    `SELECT id FROM orders
     WHERE source <> ALL($1::text[])
       AND (source_order_id = $2
            OR ($3::uuid IS NOT NULL AND id = $3::uuid AND source = $4::text))
     ORDER BY id`,
    [CRM_SOURCES, externalKey, form?.orderId ?? null, form?.source ?? null],
  );
  const [candidate, ...others] = candidates.rows;
  if (candidate === undefined) {
    return {
      kind: "unmatched",
      details: "External key din foaie nu corespunde nicio comandă din Data Core; s-a importat ca comandă nouă.",
    };
  }
  if (others.length > 0) {
    return {
      kind: "unmatched",
      details: "External key din foaie corespunde mai multor comenzi din Data Core; nu s-a legat, s-a importat ca comandă nouă.",
    };
  }
  // Comanda se blochează înainte de verificare: două ID-uri CRM cu aceeași cheie nu pot lega aceeași comandă.
  if (lockRow) await client.query("SELECT id FROM orders WHERE id = $1 FOR UPDATE", [candidate.id]);
  const taken = await client.query(`SELECT 1 FROM legacy_import_records WHERE order_id = $1`, [
    candidate.id,
  ]);
  // `reserved`: comenzile legate mai devreme în aceeași rulare (la dry-run nu s-a scris nimic în bază).
  if (taken.rows.length > 0 || reserved.has(candidate.id)) {
    return {
      kind: "unmatched",
      details: "Comanda cu acest External key e deja legată de alt ID CRM; nu s-a legat, s-a importat ca comandă nouă.",
    };
  }
  return { kind: "found", orderId: candidate.id };
}

/**
 * O comandă care există deja în Data Core (importată înainte sau comanda AI de care se leagă acum) se aduce
 * în acord cu foaia. `linked` creează și rândul din `legacy_import_records`; `updated` îi schimbă amprenta.
 */
async function syncExistingOrder(
  client: PoolClient,
  order: CrmOrder,
  orderId: string,
  normalizedPhone: string | null,
  exceptions: readonly CrmOrderException[],
  action: "updated" | "linked",
  dryRun: boolean,
): Promise<CrmOrderOutcome> {
  const snapshot = await loadSnapshot(client, orderId, !dryRun);
  // Telefon invalid: legătura existentă cu contactul nu se șterge, doar se semnalează excepția.
  let nextContactId: string | null = snapshot.order.contact_id;
  if (normalizedPhone !== null) {
    nextContactId = dryRun
      ? ((await findContactId(client, normalizedPhone)) ?? NO_CONTACT_YET)
      : await findOrCreateContact(client, order, normalizedPhone);
  }
  const linePlan = planLines(snapshot.lines, order);
  // B05 pas 5: o schimbare de status din CRM încă nescrisă în foaie nu se suprascrie cu statusul vechi din foaie.
  const keepStatus = await hasUnwrittenStatusChange(client, orderId);
  const statusKept =
    keepStatus && (snapshot.order.status !== order.status || snapshot.order.legacy_status !== order.legacyStatus);
  const fields = changedFields(snapshot, order, nextContactId, linePlan, keepStatus);
  if (!dryRun) {
    await updateOrderRow(client, orderId, order, nextContactId, keepStatus);
    await applyLinePlan(client, orderId, order, linePlan);
    if (action === "linked") {
      await insertRecord(client, orderId, order);
    } else {
      await client.query(
        `UPDATE legacy_import_records
         SET source_fingerprint = $2, raw = $3::jsonb
         WHERE order_id = $1`,
        [orderId, order.fingerprint, JSON.stringify(order.raw)],
      );
    }
    await client.query(
      `INSERT INTO audit_log (actor_type, action, entity_type, entity_id, details)
       VALUES ('system', 'crm_import_update', 'order', $1, $2::jsonb)`,
      [orderId, JSON.stringify({ fields })],
    );
    for (const exception of exceptions) await raiseException(client, orderId, exception);
  }
  return {
    id: order.id,
    action,
    exceptions: exceptions.map((exception) => exception.code),
    changedFields: fields,
    errorCode: null,
    statusKept,
  };
}

async function processOrder(
  client: PoolClient,
  order: CrmOrder,
  dryRun: boolean,
  linkedInThisRun: Set<string>,
): Promise<CrmOrderOutcome> {
  if (!dryRun) await lockKey(client, `crm-order:${order.source}:${order.id}`);

  const existing = await client.query<ExistingRecord>(
    `SELECT order_id, source_fingerprint FROM legacy_import_records
     WHERE source = $1 AND source_order_id = $2`,
    [order.source, order.id],
  );
  const record = existing.rows[0];
  if (record !== undefined && record.source_fingerprint === order.fingerprint) {
    return { id: order.id, action: "skipped", exceptions: [], changedFields: [], errorCode: null, statusKept: false };
  }

  const normalizedPhone = await normalizePhone(client, order.customerPhone);
  const exceptions: CrmOrderException[] = [...order.exceptions];
  if (normalizedPhone === null) {
    exceptions.push({
      code: CRM_EXCEPTION_CODES.phoneInvalid,
      details: "Telefonul din foaie lipsește sau nu e valid; comanda nu are contact.",
    });
  }

  if (record !== undefined) {
    return syncExistingOrder(client, order, record.order_id, normalizedPhone, exceptions, "updated", dryRun);
  }

  // ID CRM nou: mai întâi se caută comanda AI căreia îi aparține rândul (`External key`).
  if (order.externalKey !== null) {
    const match = await matchExternalKey(client, order.externalKey, !dryRun, linkedInThisRun);
    if (match.kind === "found") {
      const outcome = await syncExistingOrder(
        client,
        order,
        match.orderId,
        normalizedPhone,
        exceptions,
        "linked",
        dryRun,
      );
      linkedInThisRun.add(match.orderId);
      return outcome;
    }
    exceptions.push({ code: CRM_EXCEPTION_CODES.externalKeyUnmatched, details: match.details });
  }

  if (!dryRun) {
    const contactId =
      normalizedPhone === null ? null : await findOrCreateContact(client, order, normalizedPhone);
    const orderId = await insertOrder(client, order, contactId);
    for (const exception of exceptions) await raiseException(client, orderId, exception);
  }
  return {
    id: order.id,
    action: "imported",
    exceptions: exceptions.map((exception) => exception.code),
    changedFields: [],
    errorCode: null,
    statusKept: false,
  };
}

/** ID-urile din Data Core care nu mai apar în foaie primesc excepția `crm_import_missing_in_source`; comanda rămâne. */
async function flagMissingInSource(
  client: PoolClient,
  parse: CrmSheetParse,
  dryRun: boolean,
  outcomes: CrmOrderOutcome[],
): Promise<{ ids: string[]; connectionLost: boolean }> {
  const records = await client.query<{ order_id: string; source_order_id: string }>(
    `SELECT order_id, source_order_id FROM legacy_import_records
     WHERE source = $1 ORDER BY source_order_id`,
    [parse.crm.source],
  );
  const present = new Set(parse.sourceIds);
  const missing: string[] = [];
  let connectionLost = false;
  for (const record of records.rows) {
    if (present.has(record.source_order_id)) continue;
    missing.push(record.source_order_id);
    if (dryRun) continue;
    try {
      await client.query("BEGIN");
      await lockKey(client, `crm-order:${parse.crm.source}:${record.source_order_id}`);
      await raiseException(client, record.order_id, {
        code: CRM_EXCEPTION_CODES.missingInSource,
        details: "ID-ul nu mai apare în foaia CRM; comanda a rămas în Data Core.",
      });
      await client.query("COMMIT");
    } catch (error) {
      if (!(await rollbackQuietly(client))) connectionLost = true;
      outcomes.push({
        id: record.source_order_id,
        action: "error",
        exceptions: [],
        changedFields: [],
        errorCode: describeError(error),
        statusKept: false,
      });
    }
  }
  return { ids: missing, connectionLost };
}

export async function importCrmSheet(
  pool: Pool,
  parse: CrmSheetParse,
  options: CrmImportOptions,
): Promise<CrmImportResult> {
  const { dryRun } = options;
  const outcomes: CrmOrderOutcome[] = [];
  const linkedInThisRun = new Set<string>();
  const client = await pool.connect();
  let connectionLost = false;
  let missingInSource: string[];
  try {
    for (const order of parse.orders) {
      try {
        await client.query(dryRun ? "BEGIN READ ONLY" : "BEGIN");
        const outcome = await processOrder(client, order, dryRun, linkedInThisRun);
        await client.query(dryRun ? "ROLLBACK" : "COMMIT");
        outcomes.push(outcome);
      } catch (error) {
        if (!(await rollbackQuietly(client))) connectionLost = true;
        outcomes.push({
          id: order.id,
          action: "error",
          exceptions: [],
          changedFields: [],
          errorCode: describeError(error),
          statusKept: false,
        });
      }
    }
    const missing = await flagMissingInSource(client, parse, dryRun, outcomes);
    missingInSource = missing.ids;
    connectionLost ||= missing.connectionLost;
  } finally {
    // O conexiune care nu și-a putut anula tranzacția nu se mai întoarce în pool.
    client.release(connectionLost);
  }

  const count = (action: CrmOrderAction): number =>
    outcomes.filter((outcome) => outcome.action === action).length;
  const exceptionCounts: Record<string, number> = {};
  for (const outcome of outcomes) {
    for (const code of outcome.exceptions) {
      exceptionCounts[code] = (exceptionCounts[code] ?? 0) + 1;
    }
  }
  if (missingInSource.length > 0) {
    exceptionCounts[CRM_EXCEPTION_CODES.missingInSource] = missingInSource.length;
  }
  return {
    crm: parse.crm.key,
    dryRun,
    imported: count("imported"),
    linked: count("linked"),
    updated: count("updated"),
    skipped: count("skipped"),
    rejected: parse.rejections.length,
    errored: count("error"),
    statusKept: outcomes.filter((outcome) => outcome.statusKept).length,
    outcomes,
    missingInSource,
    exceptionCounts,
  };
}
