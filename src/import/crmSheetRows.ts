/**
 * B05 pas 2: transformarea rândurilor din foaia `Precomenzi` (CRM Skin și CRM Online) în comenzi
 * pentru Data Core. Numai funcții pure: nu citesc din Google și nu ating baza de date.
 *
 * Planul: docs/superpowers/plans/2026-11-15-b05-step2-crm-import.md.
 * Coloanele se citesc după poziție (antetele Skin au goluri la 5, 7, 8), iar antetul se validează
 * fail-closed: dacă nu e cel așteptat, nu se scrie nimic.
 */
import { createHash } from "node:crypto";

export type CrmKey = "skin" | "online";

export interface CrmDefinition {
  key: CrmKey;
  /** Valoarea din `orders.source` și `legacy_import_records.source`. */
  source: "crm_skin" | "crm_online";
  /**
   * `orders.page`: pagina CRM-ului, nu valoarea din coloana „Pagina” a rândului. Valorile sunt cele din
   * Data Core (aceleași ca la `aiOrderDraft.ts` și `shopify/mapOrder.ts`), nu cele din foaie (`Skin`).
   */
  page: "Skin Look" | "Online";
  /** Seria ID a CRM-ului: S la Skin, D la Online. */
  idPrefix: "S" | "D";
}

export const CRM_KEYS = ["skin", "online"] as const;

export const CRM_DEFINITIONS: Readonly<Record<CrmKey, CrmDefinition>> = {
  skin: { key: "skin", source: "crm_skin", page: "Skin Look", idPrefix: "S" },
  online: { key: "online", source: "crm_online", page: "Online", idPrefix: "D" },
};

/** Coloanele după poziție, în foaia `Precomenzi`. */
export const COL = {
  date: 0,
  id: 1,
  source: 2,
  name: 3,
  phone: 4,
  address: 5,
  product: 6,
  sku: 7,
  color: 8,
  quantity: 9,
  price: 10,
  status: 11,
  courier: 12,
  page: 13,
  comment: 14,
  suma: 15,
} as const;

/** Coloanele 0–15 intră în amprentă și în `raw`; cele de după (manager, apel) nu. */
export const DATA_COLUMNS = 16;

/** `External key` (numai la Skin): cheia sub care vânzătorul AI și-a scris comanda în foaie. Nu intră în amprentă. */
export const EXTERNAL_KEY_COLUMN = 19;

/** Câte coloane se citesc din fiecare rând: cele 16 de date plus `External key`. */
export const READ_COLUMNS = EXTERNAL_KEY_COLUMN + 1;

/** Antetele nenule, după poziție. Pozițiile 5, 7, 8 (Adresa, Articol, Culoare) pot fi goale la Skin și nu se verifică. */
export const REQUIRED_HEADERS: ReadonlyArray<readonly [number, string]> = [
  [0, "Data"],
  [1, "ID"],
  [2, "Sursa"],
  [3, "Nume Prenume"],
  [4, "Tel"],
  [6, "Denumire"],
  [9, "Nr. buc"],
  [10, "Pret"],
  [11, "Statut"],
  [12, "Livrat"],
  [13, "Pagina"],
  [14, "Coment"],
  [15, "suma"],
];

/** Comenzi respinse (nu se importă); apar numai în raport. */
export const CRM_REJECTION_CODES = {
  idPrefix: "crm_import_id_prefix_invalid",
  date: "crm_import_date_invalid",
  statusUnknown: "crm_import_status_unknown",
  quantity: "crm_import_quantity_invalid",
  price: "crm_import_price_invalid",
} as const;

/** Excepții la comenzi importate; se scriu în `exceptions`, fără date personale în `details`. */
export const CRM_EXCEPTION_CODES = {
  statusMixed: "crm_import_status_mixed",
  skuMissing: "crm_import_sku_missing",
  courierUnknown: "crm_import_courier_unknown",
  phoneInvalid: "crm_import_phone_invalid",
  missingInSource: "crm_import_missing_in_source",
  /** `External key` prezent, dar nicio legătură cu o comandă existentă (nu există, e ambiguă sau e deja legată). */
  externalKeyUnmatched: "crm_import_external_key_unmatched",
} as const;

export const MISSING_SKU = "FARA-SKU";
export const UNSPECIFIED_CHANNEL = "nespecificat";

/** Statutul din foaie → statutul din Data Core. Cheia: textul fără majuscule și cu spațiile strânse. */
const STATUS_MAP: ReadonlyMap<string, string> = new Map([
  ["1. precomanda", "pre_order"],
  ["19. inregistrat", "pre_order"],
  ["16. in asteptare", "on_hold"],
  ["14. apel repetat", "on_hold"],
  ["15. nu a raspuns", "no_answer"],
  ["4. anulat", "cancelled"],
  ["3. livrat", "handed_to_courier_legacy"],
  ["5. refuz", "refused_legacy"],
  ["18. schimb returnat", "exchange_returned_legacy"],
]);

/** Curierul din foaie → codul curierului din Data Core. */
const COURIER_MAP: ReadonlyMap<string, string> = new Map([
  ["victor", "qcn"],
  ["posta", "posta_moldovei"],
  ["fan", "fan_courier"],
  ["evs", "evs_curier"],
  ["np adresa", "nova_post"],
  ["np of", "nova_post"],
]);

export interface SheetRow {
  /** Numărul rândului în foaie (antetul e rândul 1). */
  rowNumber: number;
  /** Primele 20 de coloane (cele 16 de date și `External key`), exact cum au fost citite. */
  cells: string[];
}

export interface CrmOrderLine {
  lineNo: number;
  rowNumber: number;
  productName: string;
  sku: string;
  variant: string | null;
  /** Sursa rândului din foaie (coloana 2); goală = null. Un upsell nu rescrie originea comenzii. */
  sourceCode: string | null;
  quantity: number;
  /** Zecimal cu două zecimale (ex. „186.67”), trimis ca atare în `numeric(12,2)`. */
  unitPrice: string;
  unitPriceCents: number;
  /** Coloana `suma` a rândului; null dacă lipsește sau nu e un număr. */
  sumaCents: number | null;
}

export interface CrmOrderException {
  code: string;
  /** Fără date personale: numere de rând, nu valori din foaie. */
  details: string;
}

/** Dovada rândurilor sursă, păstrată în `legacy_import_records.raw`: celulele normalizate, fără telefon. */
export interface CrmOrderRaw {
  crm: CrmKey;
  rows: Array<{ row: number; cells: Array<string | null> }>;
}

export interface CrmOrder {
  crm: CrmKey;
  source: string;
  page: string;
  /** ID-ul din foaie (S… / D…), cheia comenzii în CRM-ul ei. */
  id: string;
  /** Data comenzii, AAAA-LL-ZZ. */
  occurredOn: string;
  /** Luna comenzii, AAAA-LL. */
  month: string;
  channel: string;
  pageRaw: string | null;
  status: string;
  legacyStatus: string;
  courier: string | null;
  courierRaw: string | null;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  /** `External key` din foaie (primul rând nenul); cheia comenzii AI scrisă de vânzător. Null dacă lipsește. */
  externalKey: string | null;
  lines: CrmOrderLine[];
  rowNumbers: number[];
  fingerprint: string;
  raw: CrmOrderRaw;
  /** Excepțiile constatate numai din conținutul foii (telefonul invalid se constată la scrierea în bază). */
  exceptions: CrmOrderException[];
}

export interface CrmRejection {
  /** ID-ul din foaie, fără date personale. */
  id: string;
  codes: string[];
  rowNumbers: number[];
  /** Luna din Data primului rând, dacă data e validă. */
  month: string | null;
}

export type CrmOrderBuild =
  | { kind: "order"; order: CrmOrder }
  | { kind: "rejected"; rejection: CrmRejection };

export interface CrmSheetParse {
  crm: CrmDefinition;
  /** Rândurile cu conținut citite din foaie (fără antet și fără rândurile complet goale). */
  dataRows: number;
  blankRows: number;
  /** Numerele rândurilor cu conținut dar fără ID; nu se importă. */
  rowsWithoutId: number[];
  orders: CrmOrder[];
  rejections: CrmRejection[];
  /** Toate ID-urile din foaie, inclusiv ale comenzilor respinse: pe ele se bazează „lipsă din foaie”. */
  sourceIds: string[];
}

export interface CrmHeaderMismatch {
  position: number;
  expected: string;
  found: string;
}

export class CrmSheetHeaderError extends Error {
  readonly crm: CrmKey;
  readonly mismatches: CrmHeaderMismatch[];

  constructor(crm: CrmKey, mismatches: CrmHeaderMismatch[]) {
    const described = mismatches
      .map(
        (item) =>
          `poziția ${item.position}: așteptat „${item.expected}”, găsit „${item.found === "" ? "(gol)" : item.found}”`,
      )
      .join("; ");
    super(`Antet neașteptat în foaia CRM ${crm}: ${described}. Nu am scris nimic.`);
    this.name = "CrmSheetHeaderError";
    this.crm = crm;
    this.mismatches = mismatches;
  }
}

const ZERO_WIDTH = /[\u200B\uFEFF]/g;
const UNICODE_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g;

/** Textul unei celule: fără caractere invizibile, NBSP și alte spații Unicode devin spațiu, apoi trim. */
export function normalizeCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).replace(ZERO_WIDTH, "").replace(UNICODE_SPACES, " ").trim();
}

function cell(row: SheetRow, column: number): string {
  return normalizeCell(row.cells[column]);
}

/** Cheia de căutare în tabelele de mapare: fără majuscule, spațiile strânse. Aceeași normalizare o folosesc și statusurile scrise din CRM (B05 pas 5). */
export function lookupKey(value: string): string {
  return normalizeCell(value).replace(/\s+/g, " ").toLowerCase();
}

export function findHeaderMismatches(header: readonly unknown[]): CrmHeaderMismatch[] {
  const mismatches: CrmHeaderMismatch[] = [];
  for (const [position, expected] of REQUIRED_HEADERS) {
    const found = normalizeCell(header[position]);
    if (found !== expected) mismatches.push({ position, expected, found });
  }
  return mismatches;
}

/** Statutul din Data Core sau null dacă statutul din foaie e gol ori necunoscut. */
export function mapCrmStatus(value: string): string | null {
  return STATUS_MAP.get(lookupKey(value)) ?? null;
}

export interface CrmCourierMapping {
  /** Valoarea brută din foaie; null dacă celula e goală. */
  raw: string | null;
  courier: string | null;
  /** False doar când celula are o valoare care nu se mapează. */
  known: boolean;
}

export function mapCrmCourier(value: string): CrmCourierMapping {
  const raw = normalizeCell(value);
  if (raw === "") return { raw: null, courier: null, known: true };
  const courier = COURIER_MAP.get(lookupKey(raw)) ?? null;
  return { raw, courier, known: courier !== null };
}

/** Articolul curățat: fără NBSP (U+00A0) și fără spații la capete. Gol rămâne gol. */
export function cleanSku(value: string): string {
  return value.replace(ZERO_WIDTH, "").replace(/\u00A0/g, "").trim();
}

/** Număr zecimal (punct sau virgulă ca separator zecimal) în sutimi; rotunjit la 2 zecimale ca PostgreSQL. Altfel null. */
export function parseDecimalCents(value: string): number | null {
  const compact = normalizeCell(value).replace(/\s+/g, "");
  const match = /^(\d{1,10})(?:[.,](\d+))?$/.exec(compact);
  if (match === null) return null;
  const fraction = match[2] ?? "";
  let cents = Number(match[1]) * 100 + Number(`${fraction}00`.slice(0, 2));
  if (fraction.length > 2 && fraction.charCodeAt(2) >= 53) cents += 1;
  return cents;
}

/** Cantitatea: număr întreg > 0 care încape într-un `integer`. Altfel null. */
export function parseQuantity(value: string): number | null {
  const compact = normalizeCell(value).replace(/\s+/g, "");
  if (!/^\d{1,10}$/.test(compact)) return null;
  const quantity = Number(compact);
  return quantity > 0 && quantity <= 2_147_483_647 ? quantity : null;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Data din foaie (zz.ll.aaaa) → AAAA-LL-ZZ; null dacă nu e o dată calendaristică reală. */
export function parseSheetDate(value: string): string | null {
  const match = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(normalizeCell(value));
  if (match === null) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return `${match[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const EXTERNAL_KEY_WITH_ORDER_ID =
  /^(.+):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * Cheia AI scrisă când comanda nu are `source_order_id` este `<source>:<orders.id>`
 * (`orderService.ts`). Întoarce sursa și id-ul comenzii, sau null dacă cheia nu are această formă.
 */
export function parseExternalKeyForm(externalKey: string): { source: string; orderId: string } | null {
  const match = EXTERNAL_KEY_WITH_ORDER_ID.exec(externalKey);
  if (match === null) return null;
  return { source: match[1] ?? "", orderId: (match[2] ?? "").toLowerCase() };
}

/** Sutimi → „1234.50”. */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`;
}

/** SHA-256 pe conținutul normalizat al tuturor rândurilor comenzii, coloanele 0–15 în ordine. */
export function computeFingerprint(rows: readonly SheetRow[]): string {
  const normalized = rows.map((row) =>
    Array.from({ length: DATA_COLUMNS }, (_, column) => cell(row, column)),
  );
  return createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex");
}

function formatRows(rowNumbers: readonly number[]): string {
  return rowNumbers.join(", ");
}

function firstNonEmpty(rows: readonly SheetRow[], column: number): string | null {
  for (const row of rows) {
    const value = cell(row, column);
    if (value !== "") return value;
  }
  return null;
}

/**
 * O comandă = toate rândurile cu același ID din același CRM. Întoarce comanda sau motivele respingerii
 * (comanda respinsă nu se importă). Excepțiile ușoare (SKU lipsă, statut amestecat, curier necunoscut)
 * rămân pe comandă și se scriu în `exceptions`.
 */
export function buildCrmOrder(
  crm: CrmDefinition,
  id: string,
  rows: readonly SheetRow[],
): CrmOrderBuild {
  const first = rows[0];
  if (first === undefined) throw new Error("crm_order_without_rows");

  const rejectionCodes: string[] = [];
  const reject = (code: string): void => {
    if (!rejectionCodes.includes(code)) rejectionCodes.push(code);
  };

  if (!(id.startsWith(crm.idPrefix) && id.length > crm.idPrefix.length && !/\s/.test(id))) {
    reject(CRM_REJECTION_CODES.idPrefix);
  }
  const occurredOn = parseSheetDate(cell(first, COL.date));
  if (occurredOn === null) reject(CRM_REJECTION_CODES.date);
  const status = mapCrmStatus(cell(first, COL.status));
  if (status === null) reject(CRM_REJECTION_CODES.statusUnknown);

  const lines: CrmOrderLine[] = [];
  const skuMissingRows: number[] = [];
  rows.forEach((row, index) => {
    const quantity = parseQuantity(cell(row, COL.quantity));
    const unitPriceCents = parseDecimalCents(cell(row, COL.price));
    if (quantity === null) reject(CRM_REJECTION_CODES.quantity);
    if (unitPriceCents === null) reject(CRM_REJECTION_CODES.price);
    if (quantity === null || unitPriceCents === null) return;
    const cleaned = cleanSku(row.cells[COL.sku] ?? "");
    if (cleaned === "") skuMissingRows.push(row.rowNumber);
    const color = cell(row, COL.color);
    const rowSource = cell(row, COL.source);
    lines.push({
      lineNo: index + 1,
      rowNumber: row.rowNumber,
      productName: cell(row, COL.product),
      sku: cleaned === "" ? MISSING_SKU : cleaned,
      variant: color === "" ? null : color,
      sourceCode: rowSource === "" ? null : rowSource,
      quantity,
      unitPrice: formatCents(unitPriceCents),
      unitPriceCents,
      sumaCents: parseDecimalCents(cell(row, COL.suma)),
    });
  });

  const rowNumbers = rows.map((row) => row.rowNumber);
  if (rejectionCodes.length > 0 || occurredOn === null || status === null) {
    return {
      kind: "rejected",
      rejection: {
        id,
        codes: rejectionCodes,
        rowNumbers,
        month: occurredOn === null ? null : occurredOn.slice(0, 7),
      },
    };
  }

  const exceptions: CrmOrderException[] = [];
  const statusKeys = new Set(rows.map((row) => lookupKey(cell(row, COL.status))));
  if (statusKeys.size > 1) {
    const firstKey = lookupKey(cell(first, COL.status));
    const differing = rows
      .filter((row) => lookupKey(cell(row, COL.status)) !== firstKey)
      .map((row) => row.rowNumber);
    exceptions.push({
      code: CRM_EXCEPTION_CODES.statusMixed,
      details: `Rândurile ${formatRows(differing)} din foaie au alt statut decât primul rând; s-a folosit statutul primului rând.`,
    });
  }
  if (skuMissingRows.length > 0) {
    exceptions.push({
      code: CRM_EXCEPTION_CODES.skuMissing,
      details: `Rândurile ${formatRows(skuMissingRows)} din foaie nu au articol (SKU); s-a folosit ${MISSING_SKU}.`,
    });
  }
  const courier = mapCrmCourier(firstNonEmpty(rows, COL.courier) ?? "");
  if (!courier.known) {
    exceptions.push({
      code: CRM_EXCEPTION_CODES.courierUnknown,
      details: "Curierul din foaie nu are corespondent în Data Core; courier = null, valoarea brută e în courier_raw.",
    });
  }

  const channel = cell(first, COL.source);
  return {
    kind: "order",
    order: {
      crm: crm.key,
      source: crm.source,
      page: crm.page,
      id,
      occurredOn,
      month: occurredOn.slice(0, 7),
      channel: channel === "" ? UNSPECIFIED_CHANNEL : channel,
      pageRaw: firstNonEmpty(rows, COL.page),
      status,
      legacyStatus: cell(first, COL.status),
      courier: courier.courier,
      courierRaw: courier.raw,
      customerName: firstNonEmpty(rows, COL.name),
      customerPhone: firstNonEmpty(rows, COL.phone),
      deliveryAddress: firstNonEmpty(rows, COL.address),
      externalKey: firstNonEmpty(rows, EXTERNAL_KEY_COLUMN),
      lines,
      rowNumbers,
      fingerprint: computeFingerprint(rows),
      raw: {
        crm: crm.key,
        rows: rows.map((row) => ({
          row: row.rowNumber,
          cells: Array.from({ length: DATA_COLUMNS }, (_, column) =>
            column === COL.phone ? null : cell(row, column),
          ),
        })),
      },
      exceptions,
    },
  };
}

/**
 * Validează antetul, grupează rândurile după ID și construiește comenzile.
 * `values[0]` e antetul. Aruncă `CrmSheetHeaderError` dacă antetul nu e cel așteptat.
 */
export function parseCrmSheet(
  crm: CrmDefinition,
  values: ReadonlyArray<ReadonlyArray<unknown>>,
): CrmSheetParse {
  const mismatches = findHeaderMismatches(values[0] ?? []);
  if (mismatches.length > 0) throw new CrmSheetHeaderError(crm.key, mismatches);

  const groups = new Map<string, SheetRow[]>();
  const rowsWithoutId: number[] = [];
  let blankRows = 0;
  let dataRows = 0;
  for (let index = 1; index < values.length; index += 1) {
    const raw = values[index] ?? [];
    const cells = Array.from({ length: READ_COLUMNS }, (_, column) => {
      const value = raw[column];
      return value === null || value === undefined ? "" : String(value);
    });
    const rowNumber = index + 1;
    // Un rând fără nimic în cele 16 coloane de date e gol, chiar dacă are `External key`.
    if (cells.slice(0, DATA_COLUMNS).every((value) => normalizeCell(value) === "")) {
      blankRows += 1;
      continue;
    }
    dataRows += 1;
    const id = normalizeCell(cells[COL.id]);
    if (id === "") {
      rowsWithoutId.push(rowNumber);
      continue;
    }
    const group = groups.get(id);
    if (group === undefined) groups.set(id, [{ rowNumber, cells }]);
    else group.push({ rowNumber, cells });
  }

  const orders: CrmOrder[] = [];
  const rejections: CrmRejection[] = [];
  for (const [id, rows] of groups) {
    const built = buildCrmOrder(crm, id, rows);
    if (built.kind === "order") orders.push(built.order);
    else rejections.push(built.rejection);
  }
  return { crm, dataRows, blankRows, rowsWithoutId, orders, rejections, sourceIds: [...groups.keys()] };
}
