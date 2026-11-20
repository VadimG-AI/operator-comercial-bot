/**
 * B05 pas 3: căutările din formularul „Comandă nouă”, numai citire.
 *  - clientul după telefon: ultimele 5 comenzi din ambele pagini (dată, ID CRM dacă există, produse, total, statut);
 *  - produsele din catalogul Data Core (`products` / `product_offers`), cu ofertele active.
 * Dreptul de a le apela îl verifică `crmOrderApi.ts`; aici nu există nicio verificare de rol.
 */
import type { Pool } from "pg";

import { normalizeMdPhone } from "../db/contactRepository.js";
import { formatCents } from "../import/crmSheetRows.js";

export const CUSTOMER_ORDERS_LIMIT = 5;
export const PRODUCT_SEARCH_LIMIT = 20;
export const PRODUCT_SEARCH_MIN_LENGTH = 2;

export class CrmSearchError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "CrmSearchError";
    this.field = field;
  }
}

export interface CustomerOrderView {
  id: string;
  /** Data comenzii în Chișinău, AAAA-LL-ZZ. */
  date: string;
  /** ID-ul din foaie (S… / D…), dacă importul a legat comanda de un rând CRM. */
  crmId: string | null;
  page: string | null;
  /** Produsele comenzii, de ex. „Crema antirid ×2; Crema 24K Golden ×1”. */
  products: string;
  total: string;
  /** Statutul din CRM (`legacy_status`), iar la comenzile fără el statutul din Data Core. */
  status: string;
}

export interface CustomerSearchResult {
  customer: { name: string | null; phone: string | null } | null;
  orders: CustomerOrderView[];
}

export interface CatalogOfferView {
  quantity: number;
  /** Totalul ofertei pentru cantitatea respectivă, ca text cu două zecimale. */
  price: string;
  priceCents: number;
  deliveryIncluded: boolean;
}

export interface CatalogProductView {
  sku: string;
  name: string;
  offers: CatalogOfferView[];
}

/**
 * Clientul și ultimele lui comenzi, după telefon. Comenzile se caută după contact (`phone_normalized`) și după
 * ultimele 8 cifre ale `orders.customer_phone`: o comandă AI încă nelegată de un rând CRM nu are `contact_id`.
 * Telefonul apare în răspuns numai când `includePhone` este adevărat (dreptul `order.view_phone`).
 */
export async function searchCustomerByPhone(
  pool: Pool,
  rawPhone: string,
  options: { includePhone: boolean },
): Promise<CustomerSearchResult> {
  let phone: string;
  try {
    phone = normalizeMdPhone(rawPhone.trim());
  } catch {
    throw new CrmSearchError("telefon", "Telefon invalid. Folosește un număr din Moldova, de ex. 069123456.");
  }
  const lastDigits = phone.slice(-8);

  const contact = await pool.query<{ display_name: string | null }>(
    `SELECT display_name FROM contacts
     WHERE phone_normalized = $1
     ORDER BY created_at, id
     LIMIT 1`,
    [phone],
  );
  const orders = await pool.query<{
    id: string;
    day: string;
    page: string | null;
    status: string;
    legacy_status: string | null;
    total_amount: string;
    customer_name: string | null;
    crm_id: string | null;
  }>(
    `SELECT o.id,
            to_char(o.occurred_at AT TIME ZONE 'Europe/Chisinau', 'YYYY-MM-DD') AS day,
            o.page, o.status, o.legacy_status, o.total_amount::text AS total_amount, o.customer_name,
            (SELECT record.source_order_id FROM legacy_import_records AS record WHERE record.order_id = o.id) AS crm_id
     FROM orders AS o
     WHERE o.contact_id IN (SELECT id FROM contacts WHERE phone_normalized = $1)
        OR right(regexp_replace(coalesce(o.customer_phone, ''), '[^0-9]', '', 'g'), 8) = $2
     ORDER BY o.occurred_at DESC, o.created_at DESC, o.id
     LIMIT $3`,
    [phone, lastDigits, CUSTOMER_ORDERS_LIMIT],
  );

  const ids = orders.rows.map((row) => row.id);
  const lines =
    ids.length === 0
      ? { rows: [] as Array<{ order_id: string; product_name: string; quantity: number }> }
      : await pool.query<{ order_id: string; product_name: string; quantity: number }>(
          `SELECT order_id, product_name, quantity FROM order_lines
           WHERE order_id = ANY($1::uuid[])
           ORDER BY order_id, line_no NULLS LAST, created_at, id`,
          [ids],
        );
  const productsByOrder = new Map<string, string[]>();
  for (const line of lines.rows) {
    const list = productsByOrder.get(line.order_id) ?? [];
    list.push(`${line.product_name} ×${line.quantity}`);
    productsByOrder.set(line.order_id, list);
  }

  const name = contact.rows[0]?.display_name ?? orders.rows[0]?.customer_name ?? null;
  const known = contact.rows.length > 0 || orders.rows.length > 0;
  return {
    customer: known ? { name, phone: options.includePhone ? phone : null } : null,
    orders: orders.rows.map((row) => ({
      id: row.id,
      date: row.day,
      crmId: row.crm_id,
      page: row.page,
      products: (productsByOrder.get(row.id) ?? []).join("; "),
      total: row.total_amount,
      status: row.legacy_status ?? row.status,
    })),
  };
}

/** `%`, `_` și `\` din textul căutat își pierd rolul de joker în `LIKE`. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * Produsele active din catalog (SKU sau denumire conține textul), cu ofertele active. Un text mai scurt de
 * `PRODUCT_SEARCH_MIN_LENGTH` caractere nu caută nimic.
 */
export async function searchCatalogProducts(pool: Pool, query: string): Promise<CatalogProductView[]> {
  const text = query.trim();
  if ([...text].length < PRODUCT_SEARCH_MIN_LENGTH) return [];
  const pattern = `%${escapeLike(text)}%`;
  const found = await pool.query<{ sku: string; name: string }>(
    `SELECT product.sku, product.name
     FROM products AS product
     WHERE product.status = 'active'
       AND (product.sku ILIKE $1 OR product.name ILIKE $1)
       AND EXISTS (
         SELECT 1 FROM product_offers AS offer WHERE offer.sku = product.sku AND offer.status = 'active')
     ORDER BY (product.sku ILIKE $2) DESC, product.name, product.sku
     LIMIT $3`,
    [pattern, `${escapeLike(text)}%`, PRODUCT_SEARCH_LIMIT],
  );
  if (found.rows.length === 0) return [];
  const offers = await pool.query<{
    sku: string;
    quantity: number;
    price: string;
    delivery_included: boolean;
  }>(
    `SELECT sku, quantity, price::text AS price, delivery_included
     FROM product_offers
     WHERE status = 'active' AND sku = ANY($1::text[])
     ORDER BY sku, quantity`,
    [found.rows.map((row) => row.sku)],
  );
  const bySku = new Map<string, CatalogOfferView[]>();
  for (const offer of offers.rows) {
    const list = bySku.get(offer.sku) ?? [];
    const priceCents = Math.round(Number(offer.price) * 100);
    list.push({
      quantity: offer.quantity,
      price: formatCents(priceCents),
      priceCents,
      deliveryIncluded: offer.delivery_included,
    });
    bySku.set(offer.sku, list);
  }
  return found.rows.map((row) => ({ sku: row.sku, name: row.name, offers: bySku.get(row.sku) ?? [] }));
}
