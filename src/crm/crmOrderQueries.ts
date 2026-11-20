/**
 * B05 pas 4: interogările pentru lista comenzilor (`/crm/comenzi`) și fișa comenzii (`/crm/comenzi/:id`),
 * numai citire. Planul: docs/superpowers/plans/2026-11-16-b05-step4-order-list.md.
 *
 * Drepturile se verifică aici cu `can(...)` din `permissions.ts`, nu după numele rolului:
 *  - lista: operatorul vede numai comenzile paginii lui (filtrul de pagină se impune în SQL, în plus față de ecran),
 *    celelalte roluri cu `order.view` ambele pagini; comenzile fără pagină (`orders.page IS NULL`) le vede doar ownerul;
 *  - telefonul și conversația ies din serviciu numai cu `order.view_phone`, plata numai cu `payment.view`; fără drept,
 *    datele nici nu se citesc din baza de date.
 * Valorile de la utilizator intră în SQL numai ca parametri; în textul SQL se concatenează doar numerele
 * parametrilor și fragmente fixe din cod.
 */
import type { Pool } from "pg";

import { normalizeMdPhone } from "../db/contactRepository.js";
import {
  availableStatusActions,
  deriveOrderStatuses,
  sheetStatusFromConflictError,
  type DerivedStatuses,
  type StatusAction,
  type StatusWriteState,
} from "./orderStatusActions.js";
import { CRM_PAGES, can, isCrmPage, type CrmPage, type CrmPermissionUser } from "./permissions.js";

export const ORDER_LIST_PAGE_SIZE = 50;
/** Cea mai mare pagină acceptată din query string; apără OFFSET-ul de o valoare absurdă. */
export const ORDER_LIST_MAX_PAGE = 10_000;
/** Câte produse se arată în coloana „Produse” a listei; restul apar ca „+N”. */
export const ORDER_LIST_PRODUCTS_SHOWN = 3;
export const ORDER_CONVERSATION_LIMIT = 30;
export const ORDER_FILTER_TEXT_MAX_LENGTH = 100;

const FILTER_YEAR_MIN = 2000;
const FILTER_YEAR_MAX = 2100;

/** Curierii din Data Core (`orders.courier`), cu numele din foaie la care corespund (`mapCrmCourier`). */
export const ORDER_COURIERS = [
  { code: "qcn", name: "QCN", sheetNames: "Victor" },
  { code: "nova_post", name: "Nova Post", sheetNames: "NP adresa, NP of" },
  { code: "posta_moldovei", name: "Poșta Moldovei", sheetNames: "Posta" },
  { code: "fan_courier", name: "FAN Courier", sheetNames: "FAN" },
  { code: "evs_curier", name: "EVS Curier", sheetNames: "EVS" },
] as const;
export type OrderCourierCode = (typeof ORDER_COURIERS)[number]["code"];

function isCourierCode(value: string): value is OrderCourierCode {
  return ORDER_COURIERS.some((courier) => courier.code === value);
}

/** Numele curierului pentru ecran: cel din foaie (`courier_raw`), altfel numele codului canonic. */
export function courierLabel(raw: string | null, code: string | null): string | null {
  if (raw !== null && raw.trim() !== "") return raw;
  if (code === null) return null;
  return ORDER_COURIERS.find((courier) => courier.code === code)?.name ?? code;
}

/** Ce înseamnă `orders.source` (vânzător / formular / import / shopify); valoarea necunoscută rămâne ca atare. */
export function orderSourceLabel(source: string): string {
  switch (source) {
    case "F":
      return "Vânzător AI";
    case "crm_form":
      return "Formular CRM";
    case "crm_skin":
    case "crm_online":
    case "trend_spot":
      return "Import din foaie";
    case "shopify":
      return "Shopify";
    default:
      return source;
  }
}

export function createdByTypeLabel(type: string): string {
  switch (type) {
    case "operator":
      return "Operator";
    case "ai":
      return "Vânzătorul AI";
    case "import":
      return "Import";
    case "system":
      return "Sistem";
    case "legacy":
      return "Preluată din foaie (legacy)";
    default:
      return type;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Drepturi
 * ---------------------------------------------------------------------------------------------- */

/** Paginile pe care contul are `order.view`: pagina lui la operator, ambele la celelalte roluri cu dreptul. */
export function visibleOrderPages(user: CrmPermissionUser): CrmPage[] {
  return CRM_PAGES.filter((page) => can(user, "order.view", { page }));
}

/**
 * Comenzile fără pagină (`orders.page IS NULL`, de ex. pagină nemapată la import) le vede doar ownerul. Matricea nu are o
 * acțiune dedicată, iar `audit.view` e un drept pe care nu-l are niciun alt rol.
 */
export function canViewUnassignedOrders(user: CrmPermissionUser): boolean {
  return can(user, "order.view") && can(user, "audit.view");
}

/** Dreptul `action` asupra unei comenzi de pe pagina `page`; o comandă fără pagină (`null`) o vede doar ownerul. */
export function canOnOrderPage(user: CrmPermissionUser, action: string, page: CrmPage | null): boolean {
  if (page === null) return canViewUnassignedOrders(user) && can(user, action);
  return can(user, action, { page });
}

/* ------------------------------------------------------------------------------------------------
 * Filtrele listei (query string)
 * ---------------------------------------------------------------------------------------------- */

/** Ce caută câmpul „q”: ID-ul din foaie (S… / D…), telefonul normalizat sau o parte din nume. */
export type OrderSearch =
  | { kind: "crm_id"; id: string }
  | { kind: "phone"; phone: string }
  | { kind: "name"; text: string };

/** Filtrele valide; `null` = fără filtru. `q` păstrează textul tastat, ca să se vadă din nou în formular. */
export interface OrderListFilters {
  /** Prima zi (inclusiv), AAAA-LL-ZZ. */
  from: string | null;
  /** Ultima zi (inclusiv), AAAA-LL-ZZ. */
  to: string | null;
  page: CrmPage | null;
  status: string | null;
  /** Sursa comenzii, adică `orders.channel`. */
  source: string | null;
  courier: OrderCourierCode | null;
  q: string | null;
}

export interface ParsedOrderListQuery {
  filters: OrderListFilters;
  search: OrderSearch | null;
  /** Numărul paginii de rezultate (de la 1). */
  pageNumber: number;
  /** Un mesaj pentru fiecare valoare invalidă, care a fost ignorată (fără valoarea tastată). */
  notices: string[];
}

const NOTICES = {
  from: "Data „de la” nu este validă (folosește AAAA-LL-ZZ); filtrul a fost ignorat.",
  to: "Data „până la” nu este validă (folosește AAAA-LL-ZZ); filtrul a fost ignorat.",
  page: "Pagina CRM din filtru nu este validă (Skin Look sau Online); filtrul a fost ignorat.",
  status: `Statusul din filtru nu este valid (cel mult ${ORDER_FILTER_TEXT_MAX_LENGTH} de caractere, fără caractere de control); filtrul a fost ignorat.`,
  source: `Sursa din filtru nu este validă (cel mult ${ORDER_FILTER_TEXT_MAX_LENGTH} de caractere, fără caractere de control); filtrul a fost ignorat.`,
  courier: "Curierul din filtru nu este valid; filtrul a fost ignorat.",
  search: `Căutarea nu este validă (cel mult ${ORDER_FILTER_TEXT_MAX_LENGTH} de caractere, fără caractere de control); a fost ignorată.`,
  searchPhone: "Telefonul din căutare nu este valid (de ex. 069123456); căutarea a fost ignorată.",
  pageNumber: "Numărul paginii nu este valid; se arată prima pagină.",
} as const;

const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CRM_ID_PATTERN = /^[SD]\d{1,10}$/i;
const PHONE_CHARACTERS = /^[+0-9 ().\/-]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type TextInput = { kind: "absent" } | { kind: "invalid" } | { kind: "value"; value: string };

/** Textul unui parametru: gol = fără filtru; cu caractere de control, prea lung sau repetat (listă) = invalid. */
function readText(record: Record<string, unknown>, key: string): TextInput {
  const raw = record[key];
  if (raw === undefined) return { kind: "absent" };
  if (typeof raw !== "string") return { kind: "invalid" };
  const value = raw.trim();
  if (value === "") return { kind: "absent" };
  if (CONTROL_CHARACTERS.test(value) || [...value].length > ORDER_FILTER_TEXT_MAX_LENGTH) return { kind: "invalid" };
  return { kind: "value", value };
}

/** O dată calendaristică reală AAAA-LL-ZZ, între 2000 și 2100; altfel null. */
export function parseFilterDate(value: string): string | null {
  const match = ISO_DATE.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < FILTER_YEAR_MIN || year > FILTER_YEAR_MAX || month < 1 || month > 12) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth ? value : null;
}

/** Ce fel de căutare e textul: ID din foaie, telefon (cifre și semne de telefon) sau nume. */
function classifySearch(text: string): OrderSearch | "invalid_phone" {
  if (CRM_ID_PATTERN.test(text)) return { kind: "crm_id", id: text.toUpperCase() };
  if (PHONE_CHARACTERS.test(text) && /\d/.test(text)) {
    try {
      return { kind: "phone", phone: normalizeMdPhone(text) };
    } catch {
      return "invalid_phone";
    }
  }
  return { kind: "name", text };
}

/**
 * Filtrele din query string. O valoare invalidă nu strică cererea: se ignoră și primește un mesaj (nu 500).
 * Parametrii: `de`, `pana` (date), `pagina`, `status`, `sursa`, `curier`, `q`, iar `p` e numărul paginii de rezultate
 * (`pagina` e pagina CRM, deci paginarea are alt nume).
 */
export function parseOrderListQuery(query: unknown): ParsedOrderListQuery {
  const record = typeof query === "object" && query !== null && !Array.isArray(query) ? (query as Record<string, unknown>) : {};
  const notices: string[] = [];

  const date = (key: string, notice: string): string | null => {
    const input = readText(record, key);
    if (input.kind === "absent") return null;
    const parsed = input.kind === "value" ? parseFilterDate(input.value) : null;
    if (parsed === null) notices.push(notice);
    return parsed;
  };
  const text = (key: string, notice: string): string | null => {
    const input = readText(record, key);
    if (input.kind === "absent") return null;
    if (input.kind === "invalid") {
      notices.push(notice);
      return null;
    }
    return input.value;
  };

  const from = date("de", NOTICES.from);
  const to = date("pana", NOTICES.to);

  let page: CrmPage | null = null;
  const pageInput = readText(record, "pagina");
  if (pageInput.kind !== "absent") {
    if (pageInput.kind === "value" && isCrmPage(pageInput.value)) page = pageInput.value;
    else notices.push(NOTICES.page);
  }

  const status = text("status", NOTICES.status);
  const source = text("sursa", NOTICES.source);

  let courier: OrderCourierCode | null = null;
  const courierInput = readText(record, "curier");
  if (courierInput.kind !== "absent") {
    if (courierInput.kind === "value" && isCourierCode(courierInput.value)) courier = courierInput.value;
    else notices.push(NOTICES.courier);
  }

  let q: string | null = null;
  let search: OrderSearch | null = null;
  const searchText = text("q", NOTICES.search);
  if (searchText !== null) {
    const classified = classifySearch(searchText);
    if (classified === "invalid_phone") {
      notices.push(NOTICES.searchPhone);
    } else {
      q = searchText;
      search = classified;
    }
  }

  let pageNumber = 1;
  const pageNumberInput = readText(record, "p");
  if (pageNumberInput.kind !== "absent") {
    const parsed = pageNumberInput.kind === "value" && /^\d{1,5}$/.test(pageNumberInput.value) ? Number(pageNumberInput.value) : 0;
    if (parsed >= 1 && parsed <= ORDER_LIST_MAX_PAGE) pageNumber = parsed;
    else notices.push(NOTICES.pageNumber);
  }

  return { filters: { from, to, page, status, source, courier, q }, search, pageNumber, notices };
}

/** `%`, `_` și `\` din textul căutat își pierd rolul de joker în `ILIKE`. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/* ------------------------------------------------------------------------------------------------
 * Lista
 * ---------------------------------------------------------------------------------------------- */

export interface OrderListRow {
  id: string;
  /** Data comenzii în Chișinău, `AAAA-LL-ZZ HH:MM` (comenzile importate din foi au ora 00:00). */
  date: string;
  /** ID-ul din foaie (S… / D…), dacă comanda e legată de un rând CRM. */
  crmId: string | null;
  /** Sursa comenzii (`orders.channel`). */
  source: string;
  customerName: string | null;
  /** Numai cu `order.view_phone`; altfel `null`, iar telefonul nici nu se citește din baza de date. */
  phone: string | null;
  /** Produsele pe scurt, de ex. „Crema antirid ×2; Crema 24K Golden ×1”. */
  products: string;
  total: string;
  currency: string;
  /** Statutul din CRM (`legacy_status`), iar la comenzile fără el statutul din Data Core. */
  status: string;
  courier: string | null;
  page: string | null;
  /** B05 pas 5: statusurile derivate (comandă, livrare, plată); plata e `null` fără `payment.view` pe toate paginile vizibile. */
  statuses: DerivedStatuses;
}

export interface OrderListResult {
  rows: OrderListRow[];
  pageNumber: number;
  hasNext: boolean;
  /** Filtrele aplicate (cele valide), pentru formular și pentru legăturile de paginare. */
  filters: OrderListFilters;
  notices: string[];
  /** Paginile pe care contul le poate alege în filtru. */
  pages: CrmPage[];
  /** Coloana „Telefon” și căutarea după telefon există numai cu `order.view_phone` pe toate paginile vizibile. */
  showPhone: boolean;
  /** Coloana „Status plată” există numai cu `payment.view` pe toate paginile vizibile; altfel plata nici nu se citește. */
  showPayment: boolean;
}

export type OrderListOutcome = { kind: "forbidden" } | { kind: "ok"; list: OrderListResult };

interface OrderListSqlRow {
  id: string;
  occurred_at: string;
  crm_id: string | null;
  channel: string;
  customer_name: string | null;
  customer_phone: string | null;
  total_amount: string;
  currency: string;
  status: string;
  legacy_status: string | null;
  courier: string | null;
  courier_raw: string | null;
  page: string | null;
  /** `null` când contul nu are `payment.view`: plata nu se citește din baza de date. */
  payment_matched: boolean | null;
}

const LOCAL_TIME_ZONE = "Europe/Chisinau";

/** Fragment SQL fix: momentul (coloana e scrisă în cod, nu vine de la utilizator) în ora Chișinăului, ca text. */
function localTime(column: string, format: "minutes" | "seconds" = "minutes"): string {
  const pattern = format === "minutes" ? "YYYY-MM-DD HH24:MI" : "YYYY-MM-DD HH24:MI:SS";
  return `to_char(${column} AT TIME ZONE '${LOCAL_TIME_ZONE}', '${pattern}')`;
}

function summarizeProducts(items: readonly string[]): string {
  const shown = items.slice(0, ORDER_LIST_PRODUCTS_SHOWN).join("; ");
  const hidden = items.length - ORDER_LIST_PRODUCTS_SHOWN;
  return hidden > 0 ? `${shown} +${hidden}` : shown;
}

/**
 * Lista comenzilor vizibile contului, cele mai noi întâi (`occurred_at DESC, created_at DESC, id DESC`), cu filtrele din
 * query string și 50 de rezultate pe pagină. O singură interogare cu LIMIT/OFFSET (se cere un rând în plus ca să se știe
 * dacă există pagina următoare), plus liniile comenzilor din pagină.
 */
export async function listOrders(pool: Pool, user: CrmPermissionUser, query: unknown): Promise<OrderListOutcome> {
  const pages = visibleOrderPages(user);
  if (pages.length === 0) return { kind: "forbidden" };
  const unassigned = canViewUnassignedOrders(user);
  const showPhone = pages.every((page) => can(user, "order.view_phone", { page }));
  // Statusul plății se derivă din `payment_matches`: numai cu `payment.view` pe toate paginile din listă.
  const showPayment = pages.every((page) => can(user, "payment.view", { page }));

  const parsed = parseOrderListQuery(query);
  const notices = [...parsed.notices];
  let search = parsed.search;
  let q = parsed.filters.q;
  if (search?.kind === "phone" && !showPhone) {
    notices.push("Căutarea după telefon nu este disponibilă contului tău; căutarea a fost ignorată.");
    search = null;
    q = null;
  }
  const filters: OrderListFilters = { ...parsed.filters, q };

  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  // Vizibilitatea contului se impune mereu, în plus față de orice filtru ales.
  const where: string[] = [`(o.page = ANY(${bind(pages)}::text[]) OR (${bind(unassigned)}::boolean AND o.page IS NULL))`];
  if (filters.from !== null) {
    where.push(`o.occurred_at >= ((${bind(filters.from)}::date)::timestamp AT TIME ZONE '${LOCAL_TIME_ZONE}')`);
  }
  if (filters.to !== null) {
    where.push(`o.occurred_at < (((${bind(filters.to)}::date + 1)::timestamp) AT TIME ZONE '${LOCAL_TIME_ZONE}')`);
  }
  if (filters.page !== null) where.push(`o.page = ${bind(filters.page)}::text`);
  if (filters.status !== null) where.push(`lower(COALESCE(o.legacy_status, o.status)) = lower(${bind(filters.status)}::text)`);
  if (filters.source !== null) where.push(`lower(o.channel) = lower(${bind(filters.source)}::text)`);
  if (filters.courier !== null) where.push(`o.courier = ${bind(filters.courier)}::text`);
  if (search !== null) {
    if (search.kind === "crm_id") {
      where.push(`upper(record.source_order_id) = ${bind(search.id)}::text`);
    } else if (search.kind === "phone") {
      // Ca în căutarea clientului din formular: după contact și după ultimele 8 cifre ale telefonului comenzii.
      const phone = bind(search.phone);
      const lastDigits = bind(search.phone.slice(-8));
      where.push(
        `(o.contact_id IN (SELECT contact.id FROM contacts AS contact WHERE contact.phone_normalized = ${phone}::text)
          OR right(regexp_replace(coalesce(o.customer_phone, ''), '[^0-9]', '', 'g'), 8) = ${lastDigits}::text)`,
      );
    } else {
      where.push(`o.customer_name ILIKE ${bind(`%${escapeLike(search.text)}%`)}::text`);
    }
  }
  const limit = bind(ORDER_LIST_PAGE_SIZE + 1);
  const offset = bind((parsed.pageNumber - 1) * ORDER_LIST_PAGE_SIZE);

  const found = await pool.query<OrderListSqlRow>(
    `SELECT o.id,
            ${localTime("o.occurred_at")} AS occurred_at,
            record.source_order_id AS crm_id,
            o.channel, o.customer_name,
            ${showPhone ? "o.customer_phone" : "NULL::text"} AS customer_phone,
            o.total_amount::text AS total_amount, o.currency, o.status, o.legacy_status,
            o.courier, o.courier_raw, o.page,
            ${showPayment ? "EXISTS (SELECT 1 FROM payment_matches AS pm WHERE pm.order_id = o.id AND pm.status = 'matched')" : "NULL::boolean"} AS payment_matched
     FROM orders AS o
     LEFT JOIN legacy_import_records AS record ON record.order_id = o.id
     WHERE ${where.join("\n       AND ")}
     ORDER BY o.occurred_at DESC, o.created_at DESC, o.id DESC
     LIMIT ${limit}::int OFFSET ${offset}::int`,
    params,
  );
  const hasNext = found.rows.length > ORDER_LIST_PAGE_SIZE;
  const rows = found.rows.slice(0, ORDER_LIST_PAGE_SIZE);

  const productsByOrder = new Map<string, string[]>();
  if (rows.length > 0) {
    const lines = await pool.query<{ order_id: string; product_name: string; quantity: number }>(
      `SELECT order_id, product_name, quantity FROM order_lines
       WHERE order_id = ANY($1::uuid[])
       ORDER BY order_id, line_no NULLS LAST, created_at, id`,
      [rows.map((row) => row.id)],
    );
    for (const line of lines.rows) {
      const items = productsByOrder.get(line.order_id) ?? [];
      items.push(`${line.product_name} ×${line.quantity}`);
      productsByOrder.set(line.order_id, items);
    }
  }

  return {
    kind: "ok",
    list: {
      rows: rows.map((row) => ({
        id: row.id,
        date: row.occurred_at,
        crmId: row.crm_id,
        source: row.channel,
        customerName: row.customer_name,
        phone: showPhone ? row.customer_phone : null,
        products: summarizeProducts(productsByOrder.get(row.id) ?? []),
        total: row.total_amount,
        currency: row.currency,
        status: row.legacy_status ?? row.status,
        courier: courierLabel(row.courier_raw, row.courier),
        page: row.page,
        statuses: deriveOrderStatuses({ status: row.status, paymentMatched: showPayment ? row.payment_matched === true : null }),
      })),
      pageNumber: parsed.pageNumber,
      hasNext,
      filters,
      notices,
      pages,
      showPhone,
      showPayment,
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Fișa comenzii
 * ---------------------------------------------------------------------------------------------- */

export interface OrderDetailLine {
  sku: string;
  name: string;
  quantity: number;
  unitPrice: string;
  lineTotal: string;
}

export interface OrderStatusEventView {
  /** Ora în Chișinău, `AAAA-LL-ZZ HH:MM:SS`. */
  at: string;
  from: string | null;
  to: string;
}

export interface OrderMessageView {
  direction: "inbound" | "outbound";
  at: string;
  /** `null` = mesaj fără text (atașament) sau text șters de retenție. */
  text: string | null;
}

export interface OrderCallAttemptView {
  attemptNumber: number;
  startedAt: string;
  endedAt: string | null;
  result: string;
  nextStep: string | null;
}

export interface OrderTaskView {
  type: string;
  status: string;
  dueAt: string;
  nextStep: string | null;
  result: string | null;
  completedAt: string | null;
  attempts: OrderCallAttemptView[];
}

export interface OrderDeliveryEventView {
  type: string;
  at: string;
  attemptNumber: number | null;
  contactResult: string | null;
  nextAttemptAt: string | null;
  comment: string | null;
}

export interface OrderDeliveryView {
  courier: string;
  /** Codul extern al curierului (AWB). */
  externalCode: string | null;
  status: string;
  handedOverAt: string;
  contactResult: string | null;
  nextAttemptAt: string | null;
  comment: string | null;
  events: OrderDeliveryEventView[];
}

export interface OrderPaymentView {
  provider: string;
  externalPaymentId: string;
  sourceDocument: string;
  receivedAt: string;
  gross: string;
  commission: string;
  net: string;
  status: string;
  matchStatus: string;
  difference: string | null;
  reasonCode: string | null;
  matchMethod: string;
}

export interface OrderSheetRecordView {
  /** `legacy_import_records.source`: `crm_skin`, `crm_online` sau `trend_spot`. */
  source: string;
  crmId: string;
  importedAt: string;
  /** Rândurile din foaie, din dovada păstrată la import (fără celulele rândului). */
  rowNumbers: number[];
}

export interface OrderSheetView {
  record: OrderSheetRecordView | null;
  /** Starea scrierii în foaie (`sheet_status`); `null` la comenzile preluate din foaie, unde nu se aplică. */
  writeStatus: string | null;
  writeRowNumbers: number[];
  writeErrorCode: string | null;
  writtenAt: string | null;
}

/** O acțiune de status pe care contul o poate face acum pe comandă (tranziție permisă și drept pe pagina comenzii). */
export interface OrderStatusActionView {
  action: StatusAction;
  label: string;
  /** Ecranul cere o confirmare simplă înainte de trimitere. */
  confirm: boolean;
}

/** Starea ultimei schimbări de status din coada de scriere în foaie (`crm_status_sheet_writes`). */
export interface OrderStatusSyncView {
  state: StatusWriteState;
  /** Valoarea din foaie de la care a pornit schimbarea. */
  fromStatus: string;
  /** Valoarea din foaie care trebuia scrisă; la un conflict e și statusul din CRM. */
  toStatus: string;
  /** La conflict: valoarea găsită în foaie (`""` = celulă goală); altfel `null`. */
  sheetStatus: string | null;
  attempts: number;
  /** Ora ultimei schimbări a rândului din coadă, în Chișinău, `AAAA-LL-ZZ HH:MM:SS`. */
  updatedAt: string;
}

export interface OrderDetailView {
  id: string;
  crmId: string | null;
  /** Data comenzii în Chișinău, `AAAA-LL-ZZ HH:MM`. */
  date: string;
  /** Momentul în care comanda a intrat în baza de date. */
  registeredAt: string;
  page: CrmPage | null;
  /** Sursa comenzii (`orders.channel`). */
  channel: string;
  source: string;
  createdBy: { type: string; id: string | null; name: string | null };
  comment: string | null;
  status: string;
  legacyStatus: string | null;
  customer: { name: string | null; phone: string | null; address: string | null };
  lines: OrderDetailLine[];
  total: string;
  currency: string;
  statusEvents: OrderStatusEventView[];
  /** `null` = contul nu are dreptul (secțiunea nu se arată); lista goală = nicio conversație sau niciun mesaj. */
  conversation: OrderMessageView[] | null;
  tasks: OrderTaskView[];
  /** Curierul ales în comandă (`courier_raw` sau numele codului). */
  courier: string | null;
  delivery: OrderDeliveryView | null;
  /** `null` = contul nu are `payment.view` (secțiunea nu se arată). */
  payments: OrderPaymentView[] | null;
  sheet: OrderSheetView;
  /** B05 pas 5: cele trei statusuri derivate; plata e `null` fără `payment.view`. */
  statuses: DerivedStatuses;
  /** Acțiunile de status permise contului acum (gol dacă nu are drept, dacă nu e nicio tranziție sau dacă există un conflict cu foaia). */
  statusActions: OrderStatusActionView[];
  /** Ultima schimbare de status trimisă către foaie; `null` dacă comanda n-a avut nicio schimbare din CRM. */
  statusSync: OrderStatusSyncView | null;
}

export type OrderDetailOutcome =
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "ok"; order: OrderDetailView };

interface OrderDetailSqlRow {
  id: string;
  source: string;
  conversation_id: string | null;
  contact_id: string | null;
  status: string;
  legacy_status: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  delivery_address: string | null;
  currency: string;
  total_amount: string;
  occurred_at: string;
  created_at: string;
  page: string | null;
  channel: string;
  created_by_type: string;
  created_by_id: string | null;
  comment: string | null;
  courier: string | null;
  courier_raw: string | null;
  sheet_status: string;
  sheet_row_numbers: number[] | null;
  sheet_last_error_code: string | null;
  sheet_written_at: string | null;
  crm_id: string | null;
}

interface LineSqlRow {
  sku: string;
  product_name: string;
  quantity: number;
  unit_price: string;
  line_total: string;
}

interface StatusEventSqlRow {
  old_status: string | null;
  new_status: string;
  recorded_at: string;
}

interface MessageSqlRow {
  direction: "inbound" | "outbound";
  at: string;
  body: string | null;
}

interface TaskSqlRow {
  id: string;
  task_type: string;
  status: string;
  due_at: string;
  next_step: string | null;
  result: string | null;
  completed_at: string | null;
}

interface AttemptSqlRow {
  task_id: string;
  attempt_number: number;
  started_at: string;
  ended_at: string | null;
  result: string;
  next_step: string | null;
}

interface DeliverySqlRow {
  id: string;
  courier: string;
  external_code: string | null;
  status: string;
  handed_over_at: string;
  contact_result: string | null;
  next_attempt_at: string | null;
  courier_comment: string | null;
}

interface DeliveryEventSqlRow {
  event_type: string;
  occurred_at: string;
  attempt_number: number | null;
  contact_result: string | null;
  next_attempt_at: string | null;
  comment: string | null;
}

interface PaymentSqlRow {
  provider: string;
  external_payment_id: string;
  source_document: string;
  received_at: string;
  gross_amount: string;
  commission_amount: string;
  net_amount: string;
  status: string;
  match_status: string;
  difference_amount: string | null;
  reason_code: string | null;
  match_method: string;
}

interface SheetRecordSqlRow {
  source: string;
  source_order_id: string;
  imported_at: string;
  row_numbers: number[] | null;
}

interface StatusWriteSqlRow {
  status: StatusWriteState;
  from_legacy_status: string;
  to_legacy_status: string;
  attempts: number;
  last_error: string | null;
  updated_at: string;
}

/** Răspunsul unei interogări care nu se mai face (secțiunea nu are drept sau nu are de ce să fie citită). */
function noRows<Row>(): Promise<{ rows: Row[] }> {
  return Promise.resolve({ rows: [] });
}

/**
 * Fișa unei comenzi după ID-ul intern (UUID). `not_found`: ID invalid sau inexistent; `forbidden`: comanda e pe o pagină pe
 * care contul nu are `order.view` (sau nu are pagină și contul nu e ownerul). Secțiunile cu date personale (telefon,
 * conversație) și cea a plăților se citesc numai cu dreptul respectiv.
 */
export async function getOrderDetail(pool: Pool, user: CrmPermissionUser, id: string): Promise<OrderDetailOutcome> {
  if (!UUID_PATTERN.test(id)) return { kind: "not_found" };

  const head = await pool.query<{ page: string | null }>("SELECT page FROM orders WHERE id = $1::uuid", [id]);
  const headRow = head.rows[0];
  if (headRow === undefined) return { kind: "not_found" };
  const page = isCrmPage(headRow.page) ? headRow.page : null;
  if (!canOnOrderPage(user, "order.view", page)) return { kind: "forbidden" };
  const allowPhone = canOnOrderPage(user, "order.view_phone", page);
  const allowPayments = canOnOrderPage(user, "payment.view", page);

  const orderResult = await pool.query<OrderDetailSqlRow>(
    `SELECT o.id, o.source, o.conversation_id, o.contact_id, o.status, o.legacy_status, o.customer_name,
            CASE WHEN $2::boolean THEN o.customer_phone END AS customer_phone,
            o.delivery_address, o.currency, o.total_amount::text AS total_amount,
            ${localTime("o.occurred_at")} AS occurred_at,
            ${localTime("o.created_at")} AS created_at,
            o.page, o.channel, o.created_by_type, o.created_by_id, o.comment, o.courier, o.courier_raw,
            o.sheet_status, o.sheet_row_numbers, o.sheet_last_error_code,
            ${localTime("o.sheet_written_at")} AS sheet_written_at,
            (SELECT record.source_order_id FROM legacy_import_records AS record WHERE record.order_id = o.id) AS crm_id
     FROM orders AS o
     WHERE o.id = $1::uuid`,
    [id, allowPhone],
  );
  const order = orderResult.rows[0];
  if (order === undefined) return { kind: "not_found" };

  const creatorId =
    order.created_by_type === "operator" && order.created_by_id !== null && UUID_PATTERN.test(order.created_by_id)
      ? order.created_by_id
      : null;

  // Interogările rulează una după alta (o singură conexiune la un moment dat): poolul e împărțit cu vânzătorul AI live.
  const lines = await pool.query<LineSqlRow>(
    `SELECT sku, product_name, quantity, unit_price::text AS unit_price,
            COALESCE(offer_total, quantity * unit_price)::numeric(12, 2)::text AS line_total
     FROM order_lines
     WHERE order_id = $1::uuid
     ORDER BY line_no NULLS LAST, created_at, id`,
    [id],
  );
  const statusEvents = await pool.query<StatusEventSqlRow>(
    `SELECT old_status, new_status, ${localTime("recorded_at", "seconds")} AS recorded_at
     FROM order_status_events
     WHERE order_id = $1::uuid
     ORDER BY id`,
    [id],
  );
  const creator =
    creatorId === null
      ? await noRows<{ display_name: string }>()
      : await pool.query<{ display_name: string }>("SELECT display_name FROM crm_users WHERE id = $1::uuid", [creatorId]);
  const messages =
    allowPhone && order.conversation_id !== null
      ? await pool.query<MessageSqlRow>(
          `SELECT direction, ${localTime("occurred_at")} AS at, body
           FROM messages
           WHERE conversation_id = $1::uuid
           ORDER BY occurred_at DESC, created_at DESC, id DESC
           LIMIT ${ORDER_CONVERSATION_LIMIT}`,
          [order.conversation_id],
        )
      : await noRows<MessageSqlRow>();
  // Apelurile legate de comandă, plus cele ale contactului care nu sunt legate de o altă comandă.
  const tasks = await pool.query<TaskSqlRow>(
    `SELECT task.id, task.task_type, task.status, ${localTime("task.due_at")} AS due_at, task.next_step, task.result,
            ${localTime("task.completed_at")} AS completed_at
     FROM customer_tasks AS task
     WHERE task.order_id = $1::uuid
        OR (task.order_id IS NULL AND $2::uuid IS NOT NULL AND task.contact_id = $2::uuid)
     ORDER BY task.due_at DESC, task.created_at DESC, task.id DESC`,
    [id, order.contact_id],
  );
  const delivery = await pool.query<DeliverySqlRow>(
    `SELECT id, courier, external_code, status, ${localTime("handed_over_at")} AS handed_over_at, contact_result,
            ${localTime("next_attempt_at")} AS next_attempt_at, courier_comment
     FROM deliveries
     WHERE order_id = $1::uuid`,
    [id],
  );
  const payments = allowPayments
    ? await pool.query<PaymentSqlRow>(
        `SELECT payment.provider, payment.external_payment_id, payment.source_document,
                ${localTime("payment.received_at")} AS received_at,
                payment.gross_amount::text AS gross_amount, payment.commission_amount::text AS commission_amount,
                payment.net_amount::text AS net_amount, payment.status,
                pm.status AS match_status, pm.difference_amount::text AS difference_amount,
                pm.reason_code, pm.match_method
         FROM payment_matches AS pm
         JOIN payments AS payment ON payment.id = pm.payment_id
         WHERE pm.order_id = $1::uuid
         ORDER BY payment.received_at, payment.id`,
        [id],
      )
    : await noRows<PaymentSqlRow>();
  // Rândurile din foaie se scot din dovada importului în SQL: celulele rândului (nume, adresă) nu ajung în aplicație.
  const sheetRecords = await pool.query<SheetRecordSqlRow>(
    `SELECT record.source, record.source_order_id, ${localTime("record.imported_at")} AS imported_at,
            CASE WHEN jsonb_typeof(record.raw -> 'rows') = 'array'
                 THEN (SELECT array_agg((entry.item ->> 'row')::int ORDER BY entry.idx)
                       FROM jsonb_array_elements(record.raw -> 'rows') WITH ORDINALITY AS entry(item, idx)
                       WHERE (entry.item ->> 'row') ~ '^[0-9]{1,9}$')
            END AS row_numbers
     FROM legacy_import_records AS record
     WHERE record.order_id = $1::uuid`,
    [id],
  );

  // B05 pas 5: schimbările de status trimise către foaie, cele mai noi întâi (puține pe comandă).
  const statusWrites = await pool.query<StatusWriteSqlRow>(
    `SELECT status, from_legacy_status, to_legacy_status, attempts, last_error, ${localTime("updated_at", "seconds")} AS updated_at
     FROM crm_status_sheet_writes
     WHERE order_id = $1::uuid
     ORDER BY created_at DESC, id DESC
     LIMIT 50`,
    [id],
  );

  const taskIds = tasks.rows.map((task) => task.id);
  const attempts =
    taskIds.length === 0
      ? await noRows<AttemptSqlRow>()
      : await pool.query<AttemptSqlRow>(
          `SELECT task_id, attempt_number, ${localTime("started_at")} AS started_at, ${localTime("ended_at")} AS ended_at,
                  result, next_step
           FROM call_attempts
           WHERE task_id = ANY($1::uuid[])
           ORDER BY task_id, attempt_number`,
          [taskIds],
        );
  const deliveryRow = delivery.rows[0];
  const deliveryEvents =
    deliveryRow === undefined
      ? await noRows<DeliveryEventSqlRow>()
      : await pool.query<DeliveryEventSqlRow>(
          `SELECT event_type, ${localTime("occurred_at")} AS occurred_at, attempt_number, contact_result,
                  ${localTime("next_attempt_at")} AS next_attempt_at, comment
           FROM delivery_events
           WHERE delivery_id = $1::uuid
           ORDER BY occurred_at, created_at, id`,
          [deliveryRow.id],
        );
  const sheetRecord = sheetRecords.rows[0];

  // B05 pas 5: statusurile derivate, acțiunile permise acum și starea scrierii în foaie.
  const latestWrite = statusWrites.rows[0];
  const hasConflict = statusWrites.rows.some((write) => write.status === "conflict");
  const statuses = deriveOrderStatuses({
    status: order.status,
    paymentMatched: allowPayments ? payments.rows.some((payment) => payment.match_status === "matched") : null,
  });
  // Cât timp există un conflict cu foaia, serviciul refuză orice schimbare nouă: nu se oferă butoane.
  const statusActions = hasConflict
    ? []
    : availableStatusActions(
        { status: order.status, legacyStatus: order.legacy_status, hasSheet: page !== null },
        (permission) => canOnOrderPage(user, permission, page),
      ).map((definition) => ({ action: definition.action, label: definition.label, confirm: definition.confirm }));

  return {
    kind: "ok",
    order: {
      id: order.id,
      crmId: order.crm_id,
      date: order.occurred_at,
      registeredAt: order.created_at,
      page,
      channel: order.channel,
      source: order.source,
      createdBy: { type: order.created_by_type, id: order.created_by_id, name: creator.rows[0]?.display_name ?? null },
      comment: order.comment,
      status: order.status,
      legacyStatus: order.legacy_status,
      customer: {
        name: order.customer_name,
        phone: allowPhone ? order.customer_phone : null,
        address: order.delivery_address,
      },
      lines: lines.rows.map((line) => ({
        sku: line.sku,
        name: line.product_name,
        quantity: line.quantity,
        unitPrice: line.unit_price,
        lineTotal: line.line_total,
      })),
      total: order.total_amount,
      currency: order.currency,
      statusEvents: statusEvents.rows.map((event) => ({ at: event.recorded_at, from: event.old_status, to: event.new_status })),
      conversation: allowPhone
        ? messages.rows.map((message) => ({ direction: message.direction, at: message.at, text: message.body })).reverse()
        : null,
      tasks: tasks.rows.map((task) => ({
        type: task.task_type,
        status: task.status,
        dueAt: task.due_at,
        nextStep: task.next_step,
        result: task.result,
        completedAt: task.completed_at,
        attempts: attempts.rows
          .filter((attempt) => attempt.task_id === task.id)
          .map((attempt) => ({
            attemptNumber: attempt.attempt_number,
            startedAt: attempt.started_at,
            endedAt: attempt.ended_at,
            result: attempt.result,
            nextStep: attempt.next_step,
          })),
      })),
      courier: courierLabel(order.courier_raw, order.courier),
      delivery:
        deliveryRow === undefined
          ? null
          : {
              courier: deliveryRow.courier,
              externalCode: deliveryRow.external_code,
              status: deliveryRow.status,
              handedOverAt: deliveryRow.handed_over_at,
              contactResult: deliveryRow.contact_result,
              nextAttemptAt: deliveryRow.next_attempt_at,
              comment: deliveryRow.courier_comment,
              events: deliveryEvents.rows.map((event) => ({
                type: event.event_type,
                at: event.occurred_at,
                attemptNumber: event.attempt_number,
                contactResult: event.contact_result,
                nextAttemptAt: event.next_attempt_at,
                comment: event.comment,
              })),
            },
      payments: allowPayments
        ? payments.rows.map((payment) => ({
            provider: payment.provider,
            externalPaymentId: payment.external_payment_id,
            sourceDocument: payment.source_document,
            receivedAt: payment.received_at,
            gross: payment.gross_amount,
            commission: payment.commission_amount,
            net: payment.net_amount,
            status: payment.status,
            matchStatus: payment.match_status,
            difference: payment.difference_amount,
            reasonCode: payment.reason_code,
            matchMethod: payment.match_method,
          }))
        : null,
      sheet: {
        record:
          sheetRecord === undefined
            ? null
            : {
                source: sheetRecord.source,
                crmId: sheetRecord.source_order_id,
                importedAt: sheetRecord.imported_at,
                rowNumbers: sheetRecord.row_numbers ?? [],
              },
        // Comenzile preluate din foaie vin chiar din ea; starea scrierii (`pending` implicit) nu are sens la ele.
        writeStatus: order.created_by_type === "legacy" ? null : order.sheet_status,
        writeRowNumbers: order.sheet_row_numbers ?? [],
        writeErrorCode: order.sheet_last_error_code,
        writtenAt: order.sheet_written_at,
      },
      statuses,
      statusActions,
      statusSync:
        latestWrite === undefined
          ? null
          : {
              state: latestWrite.status,
              fromStatus: latestWrite.from_legacy_status,
              toStatus: latestWrite.to_legacy_status,
              sheetStatus: latestWrite.status === "conflict" ? sheetStatusFromConflictError(latestWrite.last_error) : null,
              attempts: latestWrite.attempts,
              updatedAt: latestWrite.updated_at,
            },
    },
  };
}
