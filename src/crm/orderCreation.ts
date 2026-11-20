/**
 * B05 pas 3: serviciul de creare a unei comenzi din formularul „Comandă nouă”.
 *
 * Calea: validare → comanda în Data Core (o tranzacție: contact, comandă, linii, jurnal) → scrierea în foaia CRM a
 * paginii (`crmFormSheetSync.ts`). Comanda rămâne în baza de date și când foaia nu răspunde (`retry`).
 * ID-urile `S`/`D` nu se generează aici: le pune scriptul foii, iar importul (pasul 2) leagă rândul de comandă
 * după `External key` = `crm_form:<orders.id>`.
 *
 * Idempotența: `orders.idempotency_key` e o coloană generată din `source` și `source_order_id`, deci nu se poate
 * scrie direct. Id-ul comenzii se derivă determinist din (cont, cheia formularului), iar `source_order_id` este
 * chiar acest id: aceeași cheie dă aceeași comandă, nimic nou.
 */
import { createHash } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { normalizeMdPhone } from "../db/contactRepository.js";
import {
  formatCents,
  mapCrmCourier,
  normalizeCell,
  parseDecimalCents,
} from "../import/crmSheetRows.js";
import {
  CRM_COURIER_CHOICES,
  CRM_FORM_AUDIT_ACTIONS,
  CRM_FORM_LEGACY_STATUS,
  CRM_FORM_ORDER_STATUS,
  CRM_FORM_SOURCE,
  CRM_ORDER_SOURCES,
  CRM_SHEET_PAGE_VALUE,
  IDEMPOTENCY_KEY_PATTERN,
  MAX_ADDRESS_LENGTH,
  MAX_COMMENT_LENGTH,
  MAX_LINE_QUANTITY,
  MAX_NAME_LENGTH,
  MAX_ORDER_LINES,
  MAX_PRICE_REASON_LENGTH,
  MAX_SHEET_WRITE_ATTEMPTS,
  MIN_LINE_QUANTITY,
  type CrmCourierChoice,
} from "./crmFormConstants.js";
import {
  attemptFormOrderSheetWrite,
  externalKeyOf,
  readSheetState,
  type SheetState,
} from "./crmFormSheetSync.js";
import type { CrmSheetWriter } from "./crmSheetWriter.js";
import { CRM_PAGES, can, isCrmPage, type CrmPage, type CrmPermissionUser } from "./permissions.js";

/** Cel mai mare preț pe bucată acceptat din formular; apără `numeric(12,2)` de o cifră tastată greșit. */
export const MAX_UNIT_PRICE_CENTS = 100_000_000;

export interface FieldError {
  field: string;
  message: string;
}

export type CrmOrderErrorKind = "forbidden" | "invalid" | "sheet_not_configured";

export class CrmOrderError extends Error {
  readonly kind: CrmOrderErrorKind;
  readonly errors: FieldError[];

  constructor(kind: CrmOrderErrorKind, message: string, errors: FieldError[] = []) {
    super(message);
    this.name = "CrmOrderError";
    this.kind = kind;
    this.errors = errors;
  }
}

/** Contul care creează comanda: rolul și pagina decid dreptul, `id` și `username` ajung în comandă și în jurnal. */
export type CrmOrderUser = CrmPermissionUser & { id: string; username: string };

export interface CrmOrderDependencies {
  pool: Pool;
  writer: CrmSheetWriter;
  now?: () => Date;
}

/** Paginile pe care contul poate crea comenzi: pagina lui la operator, ambele la owner și la apeluri, niciuna la restul. */
export function creatablePages(user: CrmPermissionUser): CrmPage[] {
  return CRM_PAGES.filter((page) => can(user, "order.create", { page }));
}

/**
 * Id-ul comenzii din (cont, cheia formularului): un UUID de forma v5, derivat dintr-un SHA-256. Același cont cu
 * aceeași cheie ajunge mereu la aceeași comandă; conturi diferite nu se pot ciocni.
 */
export function deriveFormOrderId(userId: string, idempotencyKey: string): string {
  const digest = createHash("sha256").update(`${CRM_FORM_SOURCE}:${userId}:${idempotencyKey}`, "utf8").digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/* ------------------------------------------------------------------------------------------------
 * Validarea cererii
 * ---------------------------------------------------------------------------------------------- */

export interface CrmFormLineInput {
  sku: string;
  quantity: number;
  /** Prețul pe bucată cerut de operator, în sutimi; `null` = prețul din catalog. */
  priceCents: number | null;
  priceReason: string | null;
}

export interface CrmFormOrderInput {
  idempotencyKey: string;
  /** Telefonul normalizat, `373XXXXXXXX`. */
  phone: string;
  name: string;
  address: string;
  courier: CrmCourierChoice;
  source: string;
  comment: string | null;
  lines: CrmFormLineInput[];
}

export type ParsedCrmFormOrder =
  | { ok: true; value: CrmFormOrderInput }
  | { ok: false; errors: FieldError[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Text pe un singur rând: fără caractere de control, fără caractere invizibile, spațiile Unicode devin spațiu și
 * se strâng. Aceeași curățare ca a importului (`normalizeCell`), ca textul din baza de date să fie cel pe care îl
 * va citi importul din foaie.
 */
function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return normalizeCell(value.replace(/[\u0000-\u001F\u007F]+/g, " ")).replace(/\s+/g, " ");
}

function isQuantity(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  if (typeof value === "string" && /^\d{1,3}$/.test(value.trim())) return Number(value.trim());
  return null;
}

/** Validează corpul cererii. Pagina se verifică separat (ea decide dreptul); aici se verifică restul. */
export function parseCrmFormOrderInput(body: unknown): ParsedCrmFormOrder {
  const record = isRecord(body) ? body : {};
  const errors: FieldError[] = [];

  const idempotencyKey = typeof record.idempotencyKey === "string" ? record.idempotencyKey.trim() : "";
  if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    errors.push({ field: "idempotencyKey", message: "Cheia formularului lipsește sau e invalidă; reîncarcă pagina." });
  }

  let phone = "";
  try {
    phone = normalizeMdPhone((typeof record.phone === "string" ? record.phone : "").trim());
  } catch {
    errors.push({
      field: "phone",
      message: "Telefon invalid. Folosește un număr din Moldova, de ex. 069123456 sau +37369123456.",
    });
  }

  const name = cleanText(record.name) ?? "";
  if (name === "") {
    errors.push({ field: "name", message: "Completează numele și prenumele clientului." });
  } else if (name.length > MAX_NAME_LENGTH) {
    errors.push({ field: "name", message: `Numele e prea lung (cel mult ${MAX_NAME_LENGTH} de caractere).` });
  }

  const address = cleanText(record.address) ?? "";
  if (address === "") {
    errors.push({ field: "address", message: "Completează adresa de livrare." });
  } else if (address.length > MAX_ADDRESS_LENGTH) {
    errors.push({ field: "address", message: `Adresa e prea lungă (cel mult ${MAX_ADDRESS_LENGTH} de caractere).` });
  }

  const courierText = typeof record.courier === "string" ? record.courier.trim() : "";
  const courier = CRM_COURIER_CHOICES.find((choice) => choice === courierText);
  if (courier === undefined) errors.push({ field: "courier", message: "Alege curierul din listă." });

  const sourceText = typeof record.source === "string" ? record.source.trim() : "";
  const source = CRM_ORDER_SOURCES.find((choice) => choice.code === sourceText);
  if (source === undefined) errors.push({ field: "source", message: "Alege sursa comenzii din listă." });

  let comment: string | null = null;
  if (record.comment !== undefined && record.comment !== null) {
    const cleaned = cleanText(record.comment);
    if (cleaned === null) {
      errors.push({ field: "comment", message: "Comentariul trebuie să fie text." });
    } else if (cleaned.length > MAX_COMMENT_LENGTH) {
      errors.push({ field: "comment", message: `Comentariul e prea lung (cel mult ${MAX_COMMENT_LENGTH} de caractere).` });
    } else if (cleaned !== "") {
      comment = cleaned;
    }
  }

  const lines: CrmFormLineInput[] = [];
  const rawLines: unknown[] = Array.isArray(record.lines) ? record.lines : [];
  if (rawLines.length === 0) {
    errors.push({ field: "lines", message: "Adaugă cel puțin un produs." });
  } else if (rawLines.length > MAX_ORDER_LINES) {
    errors.push({ field: "lines", message: `O comandă poate avea cel mult ${MAX_ORDER_LINES} de produse.` });
  } else {
    const seen = new Set<string>();
    rawLines.forEach((raw, index) => {
      const at = `lines[${index}]`;
      const line = isRecord(raw) ? raw : {};
      const sku = typeof line.sku === "string" ? line.sku.trim() : "";
      if (sku === "") {
        errors.push({ field: `${at}.sku`, message: "Alege produsul." });
      } else if (seen.has(sku)) {
        errors.push({
          field: `${at}.sku`,
          message: `Produsul ${sku} apare de două ori; schimbă cantitatea pe o singură linie.`,
        });
      }
      seen.add(sku);

      const quantity = isQuantity(line.quantity);
      if (quantity === null || quantity < MIN_LINE_QUANTITY || quantity > MAX_LINE_QUANTITY) {
        errors.push({
          field: `${at}.quantity`,
          message: `Cantitatea trebuie să fie un număr întreg între ${MIN_LINE_QUANTITY} și ${MAX_LINE_QUANTITY}.`,
        });
      }

      let priceCents: number | null = null;
      const price = line.price;
      if (price !== undefined && price !== null && price !== "") {
        const parsed =
          typeof price === "number" || typeof price === "string" ? parseDecimalCents(String(price)) : null;
        if (parsed === null) {
          errors.push({ field: `${at}.price`, message: "Prețul trebuie să fie un număr, de ex. 270 sau 196.67." });
        } else if (parsed > MAX_UNIT_PRICE_CENTS) {
          errors.push({ field: `${at}.price`, message: "Prețul pe bucată e prea mare." });
        } else {
          priceCents = parsed;
        }
      }

      let priceReason: string | null = null;
      if (line.priceReason !== undefined && line.priceReason !== null) {
        const cleaned = cleanText(line.priceReason);
        if (cleaned === null) {
          errors.push({ field: `${at}.priceReason`, message: "Motivul prețului trebuie să fie text." });
        } else if (cleaned.length > MAX_PRICE_REASON_LENGTH) {
          errors.push({
            field: `${at}.priceReason`,
            message: `Motivul prețului e prea lung (cel mult ${MAX_PRICE_REASON_LENGTH} de caractere).`,
          });
        } else if (cleaned !== "") {
          priceReason = cleaned;
        }
      }

      if (sku !== "" && quantity !== null) lines.push({ sku, quantity, priceCents, priceReason });
    });
  }

  if (errors.length > 0 || courier === undefined || source === undefined) return { ok: false, errors };
  return {
    ok: true,
    value: { idempotencyKey, phone, name, address, courier, source: source.code, comment, lines },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Prețul liniei
 * ---------------------------------------------------------------------------------------------- */

export interface CatalogOffer {
  quantity: number;
  /** Totalul ofertei pentru `quantity` bucăți, în sutimi. */
  priceCents: number;
  deliveryIncluded: boolean;
}

export interface LinePricing {
  /** Prețul pe bucată (coloana `Pret`), în sutimi. */
  unitPriceCents: number;
  /** Totalul liniei (coloana `suma` și `order_lines.offer_total`), în sutimi. */
  lineTotalCents: number;
}

/**
 * Prețul din catalog pentru cantitatea aleasă. Oferta exactă (1, 2 sau 3 bucăți) dă totalul ei (de ex. 3 bucăți =
 * 590, nu 3 × 196,67 = 590,01), iar prețul pe bucată e totalul împărțit și rotunjit la 2 zecimale, ca la vânzătorul
 * AI. Fără ofertă exactă (peste 3 bucăți) se ia prețul unitar din catalog, adică oferta de 1 bucată, înmulțit cu
 * cantitatea. Fără nicio ofertă care să se potrivească: `null`.
 */
export function defaultLinePricing(offers: readonly CatalogOffer[], quantity: number): LinePricing | null {
  const exact = offers.find((offer) => offer.quantity === quantity);
  if (exact !== undefined) {
    return { unitPriceCents: Math.round(exact.priceCents / quantity), lineTotalCents: exact.priceCents };
  }
  const single = offers.find((offer) => offer.quantity === 1);
  if (single !== undefined) {
    return { unitPriceCents: single.priceCents, lineTotalCents: single.priceCents * quantity };
  }
  return null;
}

export interface PriceOverride {
  catalogUnitPriceCents: number;
  reason: string;
}

export type ResolvedLinePricing =
  | { ok: true; pricing: LinePricing; override: PriceOverride | null }
  | { ok: false; error: "no_offer" | "price_reason_required" };

/**
 * Prețul liniei: cel din catalog, sau cel cerut de operator. Un preț diferit de cel din catalog cere un motiv
 * nevid; totalul liniei devine cantitate × preț.
 */
export function resolveLinePricing(
  offers: readonly CatalogOffer[],
  line: Pick<CrmFormLineInput, "quantity" | "priceCents" | "priceReason">,
): ResolvedLinePricing {
  const catalog = defaultLinePricing(offers, line.quantity);
  if (catalog === null) return { ok: false, error: "no_offer" };
  if (line.priceCents === null || line.priceCents === catalog.unitPriceCents) {
    return { ok: true, pricing: catalog, override: null };
  }
  if (line.priceReason === null) return { ok: false, error: "price_reason_required" };
  return {
    ok: true,
    pricing: { unitPriceCents: line.priceCents, lineTotalCents: line.priceCents * line.quantity },
    override: { catalogUnitPriceCents: catalog.unitPriceCents, reason: line.priceReason },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Catalogul
 * ---------------------------------------------------------------------------------------------- */

interface CatalogProduct {
  sku: string;
  name: string;
  offers: CatalogOffer[];
}

/** Produsele active (cu ofertele active) pentru SKU-urile cerute; un SKU lipsă din rezultat nu există sau e inactiv. */
async function loadCatalogProducts(pool: Pool, skus: readonly string[]): Promise<Map<string, CatalogProduct>> {
  const result = await pool.query<{
    sku: string;
    name: string;
    quantity: number | null;
    price: string | null;
    delivery_included: boolean | null;
  }>(
    `SELECT product.sku, product.name, offer.quantity, offer.price::text AS price, offer.delivery_included
     FROM products AS product
     LEFT JOIN product_offers AS offer ON offer.sku = product.sku AND offer.status = 'active'
     WHERE product.status = 'active' AND product.sku = ANY($1::text[])
     ORDER BY product.sku, offer.quantity`,
    [skus],
  );
  const products = new Map<string, CatalogProduct>();
  for (const row of result.rows) {
    const product = products.get(row.sku) ?? { sku: row.sku, name: row.name, offers: [] };
    if (row.quantity !== null && row.price !== null) {
      product.offers.push({
        quantity: row.quantity,
        priceCents: Math.round(Number(row.price) * 100),
        deliveryIncluded: row.delivery_included ?? false,
      });
    }
    products.set(row.sku, product);
  }
  return products;
}

/* ------------------------------------------------------------------------------------------------
 * Scrierea în Data Core
 * ---------------------------------------------------------------------------------------------- */

interface PreparedLine {
  sku: string;
  productName: string;
  quantity: number;
  pricing: LinePricing;
  override: PriceOverride | null;
}

interface PreparedOrder {
  orderId: string;
  page: CrmPage;
  user: CrmOrderUser;
  input: CrmFormOrderInput;
  courier: string | null;
  occurredAt: Date;
  lines: PreparedLine[];
}

async function findOrCreateContact(client: PoolClient, phone: string, name: string): Promise<string> {
  // Aceeași cheie de lock ca la importul CRM și la `contactRepository`: un singur contact pe telefon.
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`contact-phone:${phone}`]);
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM contacts WHERE phone_normalized = $1 ORDER BY created_at, id LIMIT 1`,
    [phone],
  );
  const found = existing.rows[0]?.id;
  if (found !== undefined) return found;
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO contacts (display_name, phone) VALUES ($1, $2) RETURNING id`,
    [name, phone],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("contact_insert_returned_no_id");
  return id;
}

/** Adevărat dacă comanda s-a creat acum; fals dacă aceeași cheie a creat-o deja. */
async function persistOrder(pool: Pool, prepared: PreparedOrder): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Cererile paralele cu aceeași cheie se așază la rând: prima creează, următoarele găsesc comanda.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`crm-form-order:${prepared.orderId}`]);
    const existing = await client.query("SELECT 1 FROM orders WHERE id = $1", [prepared.orderId]);
    if (existing.rows.length > 0) {
      await client.query("COMMIT");
      return false;
    }

    const { input, user, page } = prepared;
    const contactId = await findOrCreateContact(client, input.phone, input.name);
    await client.query(
      `INSERT INTO orders
         (id, source, source_order_id, status, customer_name, customer_phone, delivery_address,
          page, page_raw, channel, created_by_type, created_by_id, occurred_at, contact_id,
          legacy_status, courier, courier_raw, comment)
       VALUES ($1::uuid, $2, $3::text, $4, $5, $6, $7,
               $8, $9, $10, 'operator', $11, $12, $13,
               $14, $15, $16, $17)`,
      [
        prepared.orderId,
        CRM_FORM_SOURCE,
        prepared.orderId,
        CRM_FORM_ORDER_STATUS,
        input.name,
        input.phone,
        input.address,
        page,
        CRM_SHEET_PAGE_VALUE[page],
        input.source,
        user.id,
        prepared.occurredAt,
        contactId,
        CRM_FORM_LEGACY_STATUS,
        prepared.courier,
        input.courier,
        input.comment,
      ],
    );

    let lineNo = 0;
    for (const line of prepared.lines) {
      lineNo += 1;
      await client.query(
        `INSERT INTO order_lines
           (order_id, line_no, sku, product_name, quantity, unit_price, source_code, offer_total)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          prepared.orderId,
          lineNo,
          line.sku,
          line.productName,
          line.quantity,
          formatCents(line.pricing.unitPriceCents),
          input.source,
          formatCents(line.pricing.lineTotalCents),
        ],
      );
    }

    // Jurnalul nu conține nume, telefon, adresă sau comentariu: numai ce trebuie ca să se poată relua scrierea
    // în foaie (utilizatorul) și să se vadă ce s-a creat (pagină, sursă, linii, total).
    const totalCents = prepared.lines.reduce((sum, line) => sum + line.pricing.lineTotalCents, 0);
    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, details)
       VALUES ('human', $1, $2, 'order', $3, $4::jsonb)`,
      [
        user.username,
        CRM_FORM_AUDIT_ACTIONS.created,
        prepared.orderId,
        JSON.stringify({
          username: user.username,
          role: user.role,
          page,
          channel: input.source,
          courier: prepared.courier,
          totalAmount: formatCents(totalCents),
          lines: prepared.lines.map((line) => ({
            sku: line.sku,
            quantity: line.quantity,
            unitPrice: formatCents(line.pricing.unitPriceCents),
            lineTotal: formatCents(line.pricing.lineTotalCents),
          })),
        }),
      ],
    );
    for (const line of prepared.lines) {
      if (line.override === null) continue;
      await client.query(
        `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, details)
         VALUES ('human', $1, $2, 'order', $3, $4::jsonb)`,
        [
          user.username,
          CRM_FORM_AUDIT_ACTIONS.priceOverride,
          prepared.orderId,
          JSON.stringify({
            sku: line.sku,
            quantity: line.quantity,
            catalogUnitPrice: formatCents(line.override.catalogUnitPriceCents),
            newUnitPrice: formatCents(line.pricing.unitPriceCents),
            reason: line.override.reason,
          }),
        ],
      );
    }
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/* ------------------------------------------------------------------------------------------------
 * Serviciul
 * ---------------------------------------------------------------------------------------------- */

export interface CrmOrderResult {
  /** Fals când aceeași cheie de formular a creat deja comanda (retrimitere): nimic nou. */
  created: boolean;
  orderId: string;
  externalKey: string;
  page: CrmPage;
  /** Totalul comenzii cu două zecimale, așa cum e în Data Core. */
  totalAmount: string;
  sheet: SheetState;
  /** Mesajul pentru operator. */
  message: string;
}

/** Prefixul ID-ului pe care îl pune scriptul foii. */
function idPrefix(page: CrmPage): string {
  return page === "Skin Look" ? "S" : "D";
}

function describeRows(rowNumbers: readonly number[] | null): string {
  if (rowNumbers === null || rowNumbers.length === 0) return "";
  return rowNumbers.length === 1 ? ` (rândul ${rowNumbers[0]})` : ` (rândurile ${rowNumbers.join(", ")})`;
}

/** Mesajul pentru operator, după starea scrierii în foaie. */
export function describeSheetState(page: CrmPage, state: SheetState): string {
  switch (state.status) {
    case "written":
      return `Comanda a fost salvată și scrisă în foaia CRM ${page}${describeRows(state.rowNumbers)}. ID-ul ${idPrefix(page)}… îl pune scriptul foii în câteva minute.`;
    case "retry":
      return `Comanda a fost salvată, dar nu a putut fi scrisă încă în foaia CRM ${page}. Sistemul încearcă din nou automat; nu o introduce a doua oară.`;
    case "needs_operator":
      return `Comanda a fost salvată, dar scrierea în foaia CRM ${page} a eșuat de ${MAX_SHEET_WRITE_ATTEMPTS} ori. Introdu comanda manual în foaie și anunță administratorul.`;
    default:
      return `Comanda a fost salvată; apare în foaia CRM ${page} în 1–2 minute; nu o introduce a doua oară.`;
  }
}

function sheetNotConfiguredMessage(page: CrmPage): string {
  const variable = page === "Skin Look" ? "CRM_SKIN_SHEET_ID" : "CRM_ONLINE_SHEET_ID";
  return `Foaia CRM pentru pagina ${page} nu este configurată (lipsește ${variable} sau GOOGLE_SERVICE_ACCOUNT_FILE). Comanda nu a fost salvată.`;
}

function invalid(errors: FieldError[]): CrmOrderError {
  return new CrmOrderError("invalid", errors[0]?.message ?? "Cerere invalidă.", errors);
}

/**
 * Creează o comandă din formular. Aruncă `CrmOrderError`: `forbidden` (rolul sau pagina nu permit),
 * `invalid` (cu lista câmpurilor greșite) sau `sheet_not_configured` (foaia paginii nu e configurată: nu se
 * salvează nimic). Orice altă eroare (baza de date) iese ca atare.
 */
export async function createCrmOrder(
  deps: CrmOrderDependencies,
  user: CrmOrderUser,
  body: unknown,
): Promise<CrmOrderResult> {
  const record = isRecord(body) ? body : {};

  // Pagina decide dreptul, deci se stabilește și se verifică înaintea restului cererii.
  const requested = record.page;
  let page: CrmPage | null;
  if (requested === undefined || requested === null || requested === "") {
    // Operatorul are pagina lui; owner-ul și apelurile trebuie să aleagă.
    page = isCrmPage(user.page) ? user.page : null;
  } else if (isCrmPage(requested)) {
    page = requested;
  } else {
    throw invalid([{ field: "page", message: "Pagina CRM trebuie să fie Skin Look sau Online." }]);
  }
  if (page === null) {
    if (creatablePages(user).length === 0) throw new CrmOrderError("forbidden", "Nu ai dreptul să creezi comenzi.");
    throw invalid([{ field: "page", message: "Alege pagina CRM: Skin Look sau Online." }]);
  }
  if (!can(user, "order.create", { page })) {
    throw new CrmOrderError("forbidden", `Nu ai dreptul să creezi comenzi pe pagina ${page}.`);
  }
  if (!deps.writer.hasSheetId(page)) {
    throw new CrmOrderError("sheet_not_configured", sheetNotConfiguredMessage(page));
  }

  const parsed = parseCrmFormOrderInput(record);
  if (!parsed.ok) throw invalid(parsed.errors);
  const input = parsed.value;

  const catalog = await loadCatalogProducts(
    deps.pool,
    input.lines.map((line) => line.sku),
  );
  const errors: FieldError[] = [];
  const lines: PreparedLine[] = [];
  input.lines.forEach((line, index) => {
    const product = catalog.get(line.sku);
    if (product === undefined) {
      errors.push({
        field: `lines[${index}].sku`,
        message: `Produsul ${line.sku} nu există în catalog sau nu e activ.`,
      });
      return;
    }
    const resolved = resolveLinePricing(product.offers, line);
    if (!resolved.ok) {
      errors.push(
        resolved.error === "no_offer"
          ? { field: `lines[${index}].sku`, message: `Produsul ${line.sku} nu are ofertă activă în catalog.` }
          : {
              field: `lines[${index}].priceReason`,
              message: `Prețul produsului ${line.sku} diferă de cel din catalog: scrie motivul.`,
            },
      );
      return;
    }
    lines.push({
      sku: product.sku,
      productName: product.name,
      quantity: line.quantity,
      pricing: resolved.pricing,
      override: resolved.override,
    });
  });
  if (errors.length > 0) throw invalid(errors);

  const orderId = deriveFormOrderId(user.id, input.idempotencyKey);
  const created = await persistOrder(deps.pool, {
    orderId,
    page,
    user,
    input,
    courier: mapCrmCourier(input.courier).courier,
    occurredAt: (deps.now ?? (() => new Date()))(),
    lines,
  });

  // O retrimitere nu scrie nimic: raportează starea comenzii existente (scrierea o face prima cerere sau bucla).
  const sheet = created
    ? await attemptFormOrderSheetWrite(deps.pool, deps.writer, orderId)
    : await readSheetState(deps.pool, orderId);
  if (sheet === null) throw new Error("crm_form_order_missing_after_create");
  const state: SheetState = { status: sheet.status, rowNumbers: sheet.rowNumbers, errorCode: sheet.errorCode };

  const total = await deps.pool.query<{ total_amount: string }>(
    "SELECT total_amount::text AS total_amount FROM orders WHERE id = $1",
    [orderId],
  );
  const sentence = describeSheetState(page, state);
  return {
    created,
    orderId,
    externalKey: externalKeyOf(orderId),
    page,
    totalAmount: total.rows[0]?.total_amount ?? "0.00",
    sheet: state,
    message: created ? sentence : `Această comandă era deja salvată; nu s-a creat a doua. ${sentence}`,
  };
}
