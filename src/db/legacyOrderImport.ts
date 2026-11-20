import type { Pool, PoolClient } from "pg";

export const LEGACY_ORDER_SOURCE = "trend_spot";

export interface LegacyOrderLineInput {
  sourceRaw: string;
  productName: string;
  sku: string;
  variant: string | null;
  quantity: number;
  unitPrice: number;
}

export interface LegacyOrderInput {
  caseId: string;
  scenario: string;
  orderRef: string;
  orderDate: string;
  pageRaw: string | null;
  pageCanonical: string;
  clientAnon: string;
  phoneAnon: string;
  syntheticPhone: string;
  addressAnon: string;
  statusRaw: string;
  statusCanonical: string;
  courierRaw: string | null;
  courierCanonical: string | null;
  sourceFingerprint: string;
  declaredLines: number;
  lines: LegacyOrderLineInput[];
}

export interface LegacyImportResult {
  imported: number;
  skipped: number;
  changed: number;
}

const ORDER_STATUS: Record<string, string> = {
  Precomandă: "pre_order",
  "În așteptare": "on_hold",
  Anulată: "cancelled",
  "Predată curierului (legacy)": "handed_to_courier_legacy",
  "Refuz (legacy)": "refused_legacy",
};

const COURIER: Record<string, string> = {
  QCN: "qcn",
  "Nova Post": "nova_post",
  "Poșta Moldovei": "posta_moldovei",
  "FAN Courier": "fan_courier",
  "EVS Curier": "evs_curier",
};

const UNMAPPED_PAGE = "DE VALIDAT";

function canonicalStatus(order: LegacyOrderInput): string {
  const status = ORDER_STATUS[order.statusCanonical];
  if (status === undefined) {
    throw new Error(`legacy_status_unknown:${order.orderRef}`);
  }
  return status;
}

function canonicalCourier(order: LegacyOrderInput): string | null {
  if (order.courierCanonical === null) {
    return null;
  }
  const courier = COURIER[order.courierCanonical];
  if (courier === undefined) {
    throw new Error(`legacy_courier_unknown:${order.orderRef}`);
  }
  return courier;
}

async function findOrCreateContact(
  client: PoolClient,
  order: LegacyOrderInput,
): Promise<string> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    `contact-phone:${order.syntheticPhone}`,
  ]);
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM contacts
     WHERE phone_normalized = normalize_md_contact_phone($1)
     ORDER BY created_at, id
     LIMIT 1`,
    [order.syntheticPhone],
  );
  if (existing.rows[0] !== undefined) {
    return existing.rows[0].id;
  }
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO contacts (display_name, phone) VALUES ($1, $2) RETURNING id`,
    [order.clientAnon, order.syntheticPhone],
  );
  return inserted.rows[0]!.id;
}

async function raiseException(
  client: PoolClient,
  orderId: string,
  code: string,
  details: string,
): Promise<void> {
  await client.query(
    `INSERT INTO exceptions (order_id, code, details)
     VALUES ($1, $2, $3)
     ON CONFLICT (order_id, code)
       WHERE status = 'open' AND order_id IS NOT NULL AND code LIKE 'legacy_%'
     DO NOTHING`,
    [orderId, code, details],
  );
}

async function importOne(
  client: PoolClient,
  order: LegacyOrderInput,
): Promise<keyof LegacyImportResult> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
    `legacy-order:${order.orderRef}`,
  ]);
  const existing = await client.query<{
    order_id: string;
    source_fingerprint: string;
  }>(
    `SELECT order_id, source_fingerprint FROM legacy_import_records
     WHERE source = $1 AND source_order_id = $2`,
    [LEGACY_ORDER_SOURCE, order.orderRef],
  );
  const record = existing.rows[0];
  if (record !== undefined) {
    if (record.source_fingerprint === order.sourceFingerprint) {
      return "skipped";
    }
    // Sursa s-a schimbat: comanda rămâne neatinsă, decide operatorul.
    await raiseException(
      client,
      record.order_id,
      "legacy_source_changed",
      "Rândul sursă diferă de cel importat.",
    );
    return "changed";
  }

  const contactId = await findOrCreateContact(client, order);
  const firstLine = order.lines[0];
  if (firstLine === undefined) {
    throw new Error(`legacy_order_without_lines:${order.orderRef}`);
  }
  const pageMapped = order.pageCanonical !== UNMAPPED_PAGE;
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
      LEGACY_ORDER_SOURCE,
      order.orderRef,
      canonicalStatus(order),
      order.clientAnon,
      order.phoneAnon,
      order.addressAnon,
      pageMapped ? order.pageCanonical : null,
      firstLine.sourceRaw,
      order.orderDate,
      contactId,
      order.statusRaw,
      canonicalCourier(order),
      order.courierRaw,
      order.pageRaw,
    ],
  );
  const orderId = inserted.rows[0]!.id;

  for (const [index, line] of order.lines.entries()) {
    await client.query(
      `INSERT INTO order_lines
         (order_id, line_no, sku, product_name, quantity, unit_price,
          source_code, variant)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        orderId,
        index + 1,
        line.sku,
        line.productName,
        line.quantity,
        line.unitPrice,
        line.sourceRaw,
        line.variant,
      ],
    );
  }

  await client.query(
    `INSERT INTO legacy_import_records
       (source, source_order_id, order_id, source_fingerprint, raw)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [
      LEGACY_ORDER_SOURCE,
      order.orderRef,
      orderId,
      order.sourceFingerprint,
      JSON.stringify(order),
    ],
  );

  if (!pageMapped) {
    await raiseException(
      client,
      orderId,
      "legacy_page_unmapped",
      "Pagina nu se mapează sigur.",
    );
  }
  return "imported";
}

export async function importLegacyOrders(
  pool: Pool,
  orders: LegacyOrderInput[],
): Promise<LegacyImportResult> {
  const result: LegacyImportResult = { imported: 0, skipped: 0, changed: 0 };
  for (const order of orders) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const outcome = await importOne(client, order);
      await client.query("COMMIT");
      result[outcome] += 1;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return result;
}
