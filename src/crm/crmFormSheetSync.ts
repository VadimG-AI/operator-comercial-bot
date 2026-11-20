/**
 * B05 pas 3: scrierea în foaia CRM a comenzilor create din formular, cu reluare.
 *
 * Comanda e deja în Data Core când se ajunge aici. O scriere o „revendică” (`sheet_status = 'writing'`), ca două
 * procese să nu scrie același rând; înainte de scriere se caută `External key` în foaie (un rând scris, dar
 * nerecunoscut din cauza unei erori de rețea, nu se dublează). Reușita pune `written` și numerele rândurilor;
 * eșecul pune `retry`, jurnalizează încercarea și deschide excepția `crm_form_sheet_write_failed`. Dacă altcineva a
 * scris în același rând între timp (`sheet_write_conflict`, vezi `crmSheetWriter.ts`), excepția e
 * `crm_form_sheet_write_conflict`, iar reîncercarea caută întâi rândul după `External key`. După
 * `MAX_SHEET_WRITE_ATTEMPTS` eșecuri comanda trece la `needs_operator`, cu excepția `crm_form_sheet_write_exhausted`.
 *
 * Reluările le face bucla `scripts/crm-import.ts --loop`. Codurile de eroare păstrate în baza de date nu conțin
 * date personale: mesajele Google pot repeta valori din rând, deci se păstrează doar coduri cunoscute.
 */
import type { Pool, PoolClient } from "pg";

import {
  CRM_FORM_AUDIT_ACTIONS,
  CRM_FORM_EXCEPTION_CODES,
  CRM_FORM_SOURCE,
  MAX_SHEET_WRITE_ATTEMPTS,
  SHEET_WRITE_CONFLICT_CODE,
  STALE_SHEET_CLAIM_MINUTES,
} from "./crmFormConstants.js";
import type { CrmFormSheetOrder, CrmSheetWriter } from "./crmSheetWriter.js";
import { isCrmPage, type CrmPage } from "./permissions.js";

export type SheetStatus = "pending" | "writing" | "written" | "retry" | "needs_operator";

export interface SheetState {
  status: SheetStatus;
  rowNumbers: number[] | null;
  errorCode: string | null;
}

export interface SheetAttemptResult extends SheetState {
  /** Fals când comanda nu s-a putut revendica (deja scrisă, în lucru la alt proces, la operator) sau pagina nu e configurată. */
  attempted: boolean;
}

export interface RetryReport {
  /** Comenzile pentru care s-a făcut o încercare în această rulare. */
  attempted: number;
  written: number;
  retry: number;
  needsOperator: number;
  /** Comenzi găsite, dar lăsate pe loc: foaia paginii nu e configurată sau altcineva le avea deja în lucru. */
  skipped: number;
}

export function externalKeyOf(orderId: string): string {
  return `${CRM_FORM_SOURCE}:${orderId}`;
}

/** Codul păstrat pentru o eroare de scriere: numai coduri cunoscute (`sheet_…`) sau starea HTTP; niciun text liber. */
export function describeSheetError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message.length <= 200 && /^sheet_[a-z_]+(?::[A-Za-z0-9_ ,.-]+)?$/.test(message)) return message;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "number" && Number.isInteger(code)) return `sheet_write_failed:${code}`;
  if (typeof code === "string" && /^[A-Z0-9_]{3,30}$/.test(code)) return `sheet_write_failed:${code}`;
  return "sheet_write_failed";
}

function isConflictCode(errorCode: string): boolean {
  return errorCode.startsWith(SHEET_WRITE_CONFLICT_CODE);
}

type StateRow = { sheet_status: SheetStatus; sheet_row_numbers: number[] | null; sheet_last_error_code: string | null };

function toState(row: StateRow): SheetState {
  return {
    status: row.sheet_status,
    rowNumbers: row.sheet_row_numbers,
    errorCode: row.sheet_last_error_code,
  };
}

/** Starea scrierii în foaie a unei comenzi din formular; `null` dacă nu există o astfel de comandă. */
export async function readSheetState(pool: Pool, orderId: string): Promise<SheetState | null> {
  const result = await pool.query<StateRow>(
    `SELECT sheet_status, sheet_row_numbers, sheet_last_error_code
     FROM orders WHERE id = $1 AND source = $2`,
    [orderId, CRM_FORM_SOURCE],
  );
  const row = result.rows[0];
  return row === undefined ? null : toState(row);
}

type ClaimedOrder = {
  id: string;
  page: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  delivery_address: string | null;
  channel: string;
  courier_raw: string | null;
  comment: string | null;
  occurred_at: Date;
  created_by_id: string | null;
};

type LineRow = {
  sku: string;
  product_name: string;
  variant: string | null;
  quantity: number;
  unit_price: string;
  offer_total: string | null;
};

/** O singură scriere pe comandă: trece `pending`/`retry` (sau un `writing` întrerupt) în `writing`. */
async function claim(pool: Pool, orderId: string): Promise<ClaimedOrder | null> {
  const result = await pool.query<ClaimedOrder>(
    `UPDATE orders
     SET sheet_status = 'writing', updated_at = now()
     WHERE id = $1 AND source = $2
       AND (sheet_status IN ('pending', 'retry')
            OR (sheet_status = 'writing' AND updated_at < now() - make_interval(mins => $3::int)))
     RETURNING id, page, customer_name, customer_phone, delivery_address, channel, courier_raw,
               comment, occurred_at, created_by_id`,
    [orderId, CRM_FORM_SOURCE, STALE_SHEET_CLAIM_MINUTES],
  );
  return result.rows[0] ?? null;
}

/** Utilizatorul care a creat comanda: numele din jurnalul creării (fără date personale), altfel id-ul contului. */
async function operatorOf(pool: Pool, order: ClaimedOrder): Promise<string> {
  const result = await pool.query<{ username: string | null }>(
    `SELECT details->>'username' AS username FROM audit_log
     WHERE entity_type = 'order' AND entity_id = $1 AND action = $2
     ORDER BY created_at LIMIT 1`,
    [order.id, CRM_FORM_AUDIT_ACTIONS.created],
  );
  return result.rows[0]?.username ?? order.created_by_id ?? "necunoscut";
}

async function buildSheetOrder(pool: Pool, order: ClaimedOrder, page: CrmPage): Promise<CrmFormSheetOrder> {
  const lines = await pool.query<LineRow>(
    `SELECT sku, product_name, variant, quantity, unit_price::text AS unit_price, offer_total::text AS offer_total
     FROM order_lines WHERE order_id = $1
     ORDER BY line_no NULLS LAST, created_at, id`,
    [order.id],
  );
  return {
    page,
    externalKey: externalKeyOf(order.id),
    occurredAt: order.occurred_at,
    source: order.channel,
    customerName: order.customer_name ?? "",
    phone: order.customer_phone ?? "",
    address: order.delivery_address ?? "",
    courierRaw: order.courier_raw ?? "",
    comment: order.comment,
    operator: await operatorOf(pool, order),
    lines: lines.rows.map((line) => ({
      productName: line.product_name,
      sku: line.sku,
      variant: line.variant,
      quantity: line.quantity,
      unitPrice: Number(line.unit_price),
      lineTotal: Number(line.offer_total ?? Number(line.unit_price) * line.quantity),
    })),
  };
}

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Fără dubluri: o excepție deschisă cu același cod pe aceeași comandă nu se mai adaugă. */
async function raiseException(client: PoolClient, orderId: string, code: string, details: string): Promise<void> {
  await client.query(
    `INSERT INTO exceptions (order_id, code, details)
     SELECT $1::uuid, $2::text, $3::text
     WHERE NOT EXISTS (
       SELECT 1 FROM exceptions WHERE order_id = $1::uuid AND code = $2::text AND status = 'open'
     )`,
    [orderId, code, details],
  );
}

async function markWritten(pool: Pool, orderId: string, rowNumbers: number[]): Promise<SheetState> {
  return inTransaction(pool, async (client) => {
    await client.query(
      `UPDATE orders
       SET sheet_status = 'written', sheet_row_numbers = $2, sheet_written_at = now(),
           sheet_last_error_code = NULL, updated_at = now()
       WHERE id = $1`,
      [orderId, rowNumbers],
    );
    // O scriere reușită după un eșec sau un conflict închide excepția „se reîncearcă”; comanda e în foaie.
    await client.query(
      `UPDATE exceptions SET status = 'resolved', resolved_at = now()
       WHERE order_id = $1 AND code = ANY($2::text[]) AND status = 'open'`,
      [orderId, [CRM_FORM_EXCEPTION_CODES.sheetWriteFailed, CRM_FORM_EXCEPTION_CODES.sheetWriteConflict]],
    );
    return { status: "written" as const, rowNumbers, errorCode: null };
  });
}

async function markFailed(pool: Pool, orderId: string, errorCode: string): Promise<SheetState> {
  return inTransaction(pool, async (client) => {
    const previous = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM audit_log
       WHERE entity_type = 'order' AND entity_id = $1 AND action = $2`,
      [orderId, CRM_FORM_AUDIT_ACTIONS.sheetWriteFailed],
    );
    const attempt = (previous.rows[0]?.count ?? 0) + 1;
    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, details)
       VALUES ('system', 'crm-form', $2, 'order', $1, $3::jsonb)`,
      [orderId, CRM_FORM_AUDIT_ACTIONS.sheetWriteFailed, JSON.stringify({ attempt, errorCode })],
    );
    const exhausted = attempt >= MAX_SHEET_WRITE_ATTEMPTS;
    const status: SheetStatus = exhausted ? "needs_operator" : "retry";
    const updated = await client.query<StateRow>(
      `UPDATE orders
       SET sheet_status = $2, sheet_last_error_code = $3, updated_at = now()
       WHERE id = $1
       RETURNING sheet_status, sheet_row_numbers, sheet_last_error_code`,
      [orderId, status, errorCode],
    );
    if (isConflictCode(errorCode)) {
      await raiseException(
        client,
        orderId,
        CRM_FORM_EXCEPTION_CODES.sheetWriteConflict,
        "Rândul ales în foaia CRM a fost ocupat de altcineva în timpul scrierii; nu s-a suprascris nimic, comanda se reîncearcă pe alt rând.",
      );
    } else {
      await raiseException(
        client,
        orderId,
        CRM_FORM_EXCEPTION_CODES.sheetWriteFailed,
        "Comanda din formular e salvată, dar nu a putut fi scrisă în foaia CRM; sistemul reîncearcă automat.",
      );
    }
    if (exhausted) {
      await raiseException(
        client,
        orderId,
        CRM_FORM_EXCEPTION_CODES.sheetWriteExhausted,
        `Scrierea în foaia CRM a eșuat de ${MAX_SHEET_WRITE_ATTEMPTS} ori; introdu comanda manual în foaie.`,
      );
    }
    const row = updated.rows[0];
    if (row === undefined) throw new Error("crm_form_order_missing_after_sheet_failure");
    return toState(row);
  });
}

/**
 * O încercare de scriere în foaie pentru o comandă din formular. Nu aruncă erori de foaie: un eșec devine `retry`
 * (sau `needs_operator` după ultima încercare) și se întoarce în rezultat.
 */
export async function attemptFormOrderSheetWrite(
  pool: Pool,
  writer: CrmSheetWriter,
  orderId: string,
): Promise<SheetAttemptResult> {
  const current = await readSheetState(pool, orderId);
  if (current === null) throw new Error("crm_form_order_not_found");

  const pageResult = await pool.query<{ page: string | null }>("SELECT page FROM orders WHERE id = $1", [orderId]);
  const page = pageResult.rows[0]?.page ?? null;
  if (!isCrmPage(page) || !writer.isConfigured(page)) return { ...current, attempted: false };

  const order = await claim(pool, orderId);
  if (order === null) return { ...current, attempted: false };

  // Rândul se construiește din baza de date înainte de a atinge foaia: o eroare de bază de date nu se
  // înregistrează ca eșec al foii (comanda rămâne `writing` și se reia după `STALE_SHEET_CLAIM_MINUTES`).
  const sheetOrder = await buildSheetOrder(pool, order, page);
  const externalKey = externalKeyOf(orderId);

  const expected = sheetOrder.lines.length;
  let rowNumbers: number[] | null;
  let failure: unknown;
  try {
    // Un rând scris la o încercare întreruptă (sau după un conflict) se recunoaște după `External key` și nu se scrie
    // a doua oară. Dacă s-au păstrat doar o parte din rândurile comenzii, comanda nu e scrisă întreagă: conflict.
    const existing = await writer.findByExternalKey(page, externalKey);
    if (existing !== null && existing.rowNumbers.length < expected) {
      throw new Error(`${SHEET_WRITE_CONFLICT_CODE}:found_${existing.rowNumbers.length}_of_${expected}`);
    }
    rowNumbers = (existing ?? (await writer.appendOrder(page, sheetOrder))).rowNumbers;
  } catch (error) {
    failure = error;
    rowNumbers = null;
    // Un conflict nu se repară pe loc (comanda rămâne în reîncercare, iar următoarea încercare caută întâi rândul).
    // Orice altă eroare poate veni după ce rândul a ajuns în foaie (răspuns pierdut): o ultimă căutare după cheie.
    if (!isConflictCode(describeSheetError(error))) {
      try {
        const reconciled = await writer.findByExternalKey(page, externalKey);
        if (reconciled !== null && reconciled.rowNumbers.length >= expected) rowNumbers = reconciled.rowNumbers;
      } catch {
        // Foaia nu răspunde sau lipsesc antetele: rămâne eroarea inițială.
      }
    }
  }

  const state =
    rowNumbers === null
      ? await markFailed(pool, orderId, describeSheetError(failure))
      : await markWritten(pool, orderId, rowNumbers);
  return { ...state, attempted: true };
}

/**
 * Scrie comenzile din formular în `pending` (salvate de un API fără acces la foaie) și reîncearcă `retry`, plus cele rămase în `writing` de mai
 * mult de `STALE_SHEET_CLAIM_MINUTES` (un proces oprit la mijloc). Comenzile din paginile cu foaia neconfigurată
 * rămân neatinse.
 */
export async function retryFormSheetWrites(
  pool: Pool,
  writer: CrmSheetWriter,
  options: { limit?: number } = {},
): Promise<RetryReport> {
  const candidates = await pool.query<{ id: string; page: string | null }>(
    `SELECT id, page FROM orders
     WHERE source = $1
       AND (sheet_status IN ('retry', 'pending')
            OR (sheet_status = 'writing' AND updated_at < now() - make_interval(mins => $2::int)))
     ORDER BY created_at, id
     LIMIT $3`,
    [CRM_FORM_SOURCE, STALE_SHEET_CLAIM_MINUTES, options.limit ?? 50],
  );
  const report: RetryReport = { attempted: 0, written: 0, retry: 0, needsOperator: 0, skipped: 0 };
  for (const candidate of candidates.rows) {
    const result = await attemptFormOrderSheetWrite(pool, writer, candidate.id);
    if (!result.attempted) {
      report.skipped += 1;
      continue;
    }
    report.attempted += 1;
    if (result.status === "written") report.written += 1;
    else if (result.status === "needs_operator") report.needsOperator += 1;
    else report.retry += 1;
  }
  return report;
}
