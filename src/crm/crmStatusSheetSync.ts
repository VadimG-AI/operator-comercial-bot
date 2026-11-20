/**
 * B05 pas 5: scrierea statusurilor schimbate în CRM în coloana `Statut` (L) a foii `Precomenzi`. Planul:
 * docs/superpowers/plans/2026-11-16-b05-step5-statuses.md.
 *
 * Serviciul `orderStatusService.ts` salvează schimbarea în Data Core și o pune în coada `crm_status_sheet_writes`; API-ul nu are
 * acces la Google. Bucla `scripts/crm-import.ts --loop` (containerul cu cheia Google) rulează `syncStatusWrites` după import și
 * după `retryFormSheetWrites`:
 *  1. rândurile comenzii se caută în foaia paginii după ID-ul S/D (coloana B, din `legacy_import_records`) sau, la comenzile din
 *     formular și ale vânzătorului AI, după `External key`; foaia (coloanele B..T) se citește o dată pe rulare, nu pe comandă;
 *  2. NICIO celulă nu se scrie înainte de verificare: rândurile se recitesc imediat înainte de scriere (altă poziție = foaia s-a
 *     mutat, se reîncearcă), iar fiecare celulă L trebuie să aibă valoarea de la care pornește schimbarea (`from_legacy_status`),
 *     cu normalizarea importului. Dacă una are altceva → `conflict`: nu se scrie nimic, comanda primește excepția
 *     `crm_status_sheet_conflict`. O celulă care are deja valoarea nouă (o scriere întreruptă după trimitere) nu se mai scrie;
 *     o celulă L cu formulă nu se suprascrie niciodată (tot `conflict`);
 *  3. se scriu numai celulele L ale acelor rânduri, într-un singur `values.batchUpdate` (USER_ENTERED, ca la formular); G, P și
 *     restul rândului rămân neatinse. Apoi L se recitește: potrivire cu valoarea nouă → `written`.
 * Rândul negăsit sau o eroare a foii: încercarea se numără și rândul rămâne `pending`; la a cincea încercare trece la
 * `needs_operator`, cu excepția `crm_status_sheet_write_exhausted`. Codurile de eroare păstrate nu conțin date personale.
 */
import type { Pool, PoolClient } from "pg";

import { CRM_DEFINITIONS, COL, findHeaderMismatches, lookupKey, normalizeCell } from "../import/crmSheetRows.js";
import { columnName, neutralizeSheetText, normalizeSheetHeaders } from "../orders/googleSheetsClient.js";
import { CRM_FORM_SOURCE, MAX_SHEET_WRITE_ATTEMPTS, STALE_SHEET_CLAIM_MINUTES } from "./crmFormConstants.js";
import { describeSheetError, externalKeyOf } from "./crmFormSheetSync.js";
import { CRM_FORM_SHEET_NAME, createGoogleCrmSheetsApi, type CrmSheetsApi } from "./crmSheetWriter.js";
import {
  CRM_STATUS_EXCEPTION_CODES,
  STATUS_CONFLICT_ERROR_PREFIX,
  sanitizeSheetStatus,
} from "./orderStatusActions.js";
import { CRM_PAGES, type CrmPage } from "./permissions.js";

/** Scrierea unei schimbări de status se încearcă cel mult de atâtea ori (ca scrierea comenzilor din formular). */
export const MAX_STATUS_WRITE_ATTEMPTS = MAX_SHEET_WRITE_ATTEMPTS;

/** Câte rânduri din coadă se iau la o rulare a buclei. */
export const STATUS_SYNC_BATCH_LIMIT = 50;

/** Ce se păstrează ca „valoare din foaie” când celula L are o formulă în loc de text. */
export const FORMULA_CELL_VALUE = "formulă în celulă";

/* ------------------------------------------------------------------------------------------------
 * Clientul foii
 * ---------------------------------------------------------------------------------------------- */

/** Un rând din foaie, cât interesează scrierea statusului (numărul rândului: antetul e rândul 1). */
export interface StatusSheetRow {
  row: number;
  /** ID-ul S/D din coloana B (normalizat). */
  id: string;
  /** Statusul din coloana L (text, normalizat doar la capete). */
  status: string;
  /** `External key` (normalizat); gol dacă foaia nu are coloana. */
  key: string;
}

export interface StatusSheetLayout {
  /** Poziția (de la 0) a coloanei `External key`; `null` dacă antetul foii nu o are. */
  keyIndex: number | null;
}

export interface StatusSheetSnapshot {
  layout: StatusSheetLayout;
  rows: StatusSheetRow[];
}

/** Partea din foaie de care are nevoie scrierea statusurilor; o înlocuiește un client fals în teste. */
export interface StatusSheetClient {
  /** Pagina are ID-ul foii și clientul Google (în acest proces). */
  isConfigured(page: CrmPage): boolean;
  /** Antetul (validat) și coloanele B..T ale foii, o singură citire de date. */
  readSnapshot(page: CrmPage): Promise<StatusSheetSnapshot>;
  /** Rândurile `first..last` (inclusiv), recitite pentru verificare; un rând lipsă vine cu celule goale. */
  readRows(page: CrmPage, layout: StatusSheetLayout, first: number, last: number): Promise<StatusSheetRow[]>;
  /** Rândurile din `first..last` ale căror celule L conțin o formulă (nu text): o formulă nu se suprascrie niciodată. */
  readFormulaRows(page: CrmPage, first: number, last: number): Promise<Set<number>>;
  /** Scrie `value` în coloana L a rândurilor date, într-un singur `values.batchUpdate`; nu atinge nicio altă celulă. */
  writeStatuses(page: CrmPage, rows: readonly number[], value: string): Promise<void>;
}

function quotedSheet(sheetName: string): string {
  return `'${sheetName.replaceAll("'", "''")}'`;
}

export function createStatusSheetClient(options: {
  /** Foaia fiecărei pagini; o pagină fără ID nu e configurată. */
  spreadsheetIds: Partial<Record<CrmPage, string | undefined>>;
  /** Clientul Google; fără el nicio pagină nu e configurată. */
  sheets: CrmSheetsApi | undefined;
  sheetName?: string;
}): StatusSheetClient {
  const quoted = quotedSheet(options.sheetName ?? CRM_FORM_SHEET_NAME);
  const statusColumn = columnName(COL.status);

  function target(page: CrmPage): { api: CrmSheetsApi; spreadsheetId: string } {
    const spreadsheetId = options.spreadsheetIds[page];
    if (options.sheets === undefined || spreadsheetId === undefined || spreadsheetId === "") {
      throw new Error(`sheet_not_configured:${page}`);
    }
    return { api: options.sheets, spreadsheetId };
  }

  /** Coloanele B..`lastIndex` ale unui interval de rânduri, ca rânduri tipizate. */
  function parseRows(values: readonly (readonly unknown[])[], firstRow: number, count: number | null, layout: StatusSheetLayout): StatusSheetRow[] {
    const total = count ?? values.length;
    return Array.from({ length: total }, (_, offset) => {
      const cells = values[offset] ?? [];
      return {
        row: firstRow + offset,
        id: normalizeCell(cells[COL.id - COL.id]),
        status: normalizeCell(cells[COL.status - COL.id]),
        key: layout.keyIndex === null ? "" : normalizeCell(cells[layout.keyIndex - COL.id]),
      };
    });
  }

  function lastColumnIndex(layout: StatusSheetLayout): number {
    return Math.max(COL.status, layout.keyIndex ?? COL.status);
  }

  return {
    isConfigured(page) {
      const spreadsheetId = options.spreadsheetIds[page];
      return options.sheets !== undefined && spreadsheetId !== undefined && spreadsheetId !== "";
    },

    async readSnapshot(page) {
      const { api, spreadsheetId } = target(page);
      const header = await api.spreadsheets.values.get({ spreadsheetId, range: `${quoted}!1:1` });
      const rawHeader = header.data.values?.[0] ?? [];
      // Aceleași poziții de antet pe care le cere importul: fără ele nu se scrie nimic în coloana L.
      if (findHeaderMismatches(rawHeader).length > 0) throw new Error("sheet_header_mismatch");
      const keyIndex = normalizeSheetHeaders(rawHeader).indexOf("external_key");
      const layout: StatusSheetLayout = { keyIndex: keyIndex < 0 ? null : keyIndex };
      const response = await api.spreadsheets.values.get({
        spreadsheetId,
        range: `${quoted}!${columnName(COL.id)}2:${columnName(lastColumnIndex(layout))}`,
      });
      return { layout, rows: parseRows(response.data.values ?? [], 2, null, layout) };
    },

    async readRows(page, layout, first, last) {
      const { api, spreadsheetId } = target(page);
      const response = await api.spreadsheets.values.get({
        spreadsheetId,
        range: `${quoted}!${columnName(COL.id)}${first}:${columnName(lastColumnIndex(layout))}${last}`,
      });
      return parseRows(response.data.values ?? [], first, last - first + 1, layout);
    },

    async readFormulaRows(page, first, last) {
      const { api, spreadsheetId } = target(page);
      const response = await api.spreadsheets.values.get({
        spreadsheetId,
        range: `${quoted}!${statusColumn}${first}:${statusColumn}${last}`,
        valueRenderOption: "FORMULA",
      });
      const formulas = new Set<number>();
      (response.data.values ?? []).forEach((row, offset) => {
        const cell = row[0];
        if (typeof cell === "string" && cell.trimStart().startsWith("=")) formulas.add(first + offset);
      });
      return formulas;
    },

    async writeStatuses(page, rows, value) {
      if (rows.length === 0) return;
      const { api, spreadsheetId } = target(page);
      await api.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: rows.map((row) => ({ range: `${quoted}!${statusColumn}${row}`, values: [[neutralizeSheetText(value)]] })),
        },
      });
    },
  };
}

/**
 * Clientul din configurația aplicației: ca writerul formularului, numai foile din `CRM_SKIN_SHEET_ID` / `CRM_ONLINE_SHEET_ID`
 * și numai cu `GOOGLE_SERVICE_ACCOUNT_FILE`. Fără ele nicio pagină nu e configurată și nu se scrie nimic (nici în foile reale
 * din `CRM_SPREADSHEETS`, pe care le citește doar importul).
 */
export function createStatusSheetClientFromConfig(config: {
  googleServiceAccountFile?: string | undefined;
  crmSkinSheetId?: string | undefined;
  crmOnlineSheetId?: string | undefined;
}): StatusSheetClient {
  const spreadsheetIds = { "Skin Look": config.crmSkinSheetId, Online: config.crmOnlineSheetId };
  const hasSheet = spreadsheetIds["Skin Look"] !== undefined || spreadsheetIds.Online !== undefined;
  return createStatusSheetClient({
    spreadsheetIds,
    sheets: hasSheet && config.googleServiceAccountFile !== undefined ? createGoogleCrmSheetsApi(config.googleServiceAccountFile) : undefined,
  });
}

/* ------------------------------------------------------------------------------------------------
 * Coada
 * ---------------------------------------------------------------------------------------------- */

export interface StatusSyncReport {
  /** Rânduri din coadă luate în lucru în această rulare. */
  attempted: number;
  written: number;
  conflict: number;
  /** Rămase `pending` după o încercare eșuată (se reiau la rularea următoare). */
  retry: number;
  needsOperator: number;
  /** Rânduri `pending` lăsate pe loc: foaia paginii lor nu e configurată în acest proces. */
  skipped: number;
}

interface ClaimedWrite {
  id: string;
  order_id: string;
  page: CrmPage;
  from_legacy_status: string;
  to_legacy_status: string;
  attempts: number;
  created_at: Date;
}

/** O scriere o „revendică” (`status = 'writing'`), ca două procese să nu scrie același rând; `SKIP LOCKED` sare peste rândurile deja în lucru. */
async function claimWrites(pool: Pool, pages: readonly CrmPage[], limit: number): Promise<ClaimedWrite[]> {
  const claimed = await pool.query<ClaimedWrite>(
    `WITH picked AS (
       SELECT id FROM crm_status_sheet_writes
       WHERE page = ANY($1::text[])
         AND (status = 'pending'
              OR (status = 'writing' AND updated_at < now() - make_interval(mins => $2::int)))
       ORDER BY created_at, id
       LIMIT $3
       FOR UPDATE SKIP LOCKED
     )
     UPDATE crm_status_sheet_writes AS write
     SET status = 'writing', updated_at = now()
     FROM picked
     WHERE write.id = picked.id
     RETURNING write.id, write.order_id, write.page, write.from_legacy_status, write.to_legacy_status, write.attempts, write.created_at`,
    [pages, STALE_SHEET_CLAIM_MINUTES, limit],
  );
  return claimed.rows.sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id));
}

interface OrderLookup {
  /** ID-ul S/D al rândului CRM legat de comandă (numai din foaia paginii), dacă importul a legat-o. */
  crmId: string | null;
  /** Cheile sub care comanda ar putea apărea în `External key`. */
  externalKeys: string[];
}

/** `External key` al comenzii: formularul scrie `crm_form:<id>`, vânzătorul AI `source_order_id` sau `<sursă>:<id>`. */
async function lookupOrder(pool: Pool, write: ClaimedWrite): Promise<OrderLookup> {
  const crmSource = Object.values(CRM_DEFINITIONS).find((definition) => definition.page === write.page)?.source ?? null;
  const found = await pool.query<{ id: string; source: string; source_order_id: string | null; crm_id: string | null }>(
    `SELECT o.id, o.source, o.source_order_id,
            (SELECT record.source_order_id FROM legacy_import_records AS record
             WHERE record.order_id = o.id AND record.source = $2) AS crm_id
     FROM orders AS o WHERE o.id = $1::uuid`,
    [write.order_id, crmSource],
  );
  const order = found.rows[0];
  if (order === undefined) return { crmId: null, externalKeys: [] };
  const key = order.source === CRM_FORM_SOURCE ? externalKeyOf(order.id) : (order.source_order_id ?? `${order.source}:${order.id}`);
  return { crmId: order.crm_id, externalKeys: [key] };
}

interface LocatedRows {
  by: "id" | "key";
  rows: StatusSheetRow[];
}

function locateRows(snapshot: StatusSheetSnapshot, order: OrderLookup): LocatedRows {
  if (order.crmId !== null) {
    const byId = snapshot.rows.filter((row) => row.id !== "" && row.id === order.crmId);
    if (byId.length > 0) return { by: "id", rows: byId };
  }
  const keys = new Set(order.externalKeys);
  return { by: "key", rows: snapshot.layout.keyIndex === null ? [] : snapshot.rows.filter((row) => row.key !== "" && keys.has(row.key)) };
}

type Verdict = { kind: "written" } | { kind: "conflict"; sheetValue: string } | { kind: "failed"; code: string };

function sameIdentity(located: LocatedRows, snapshotRow: StatusSheetRow, freshRow: StatusSheetRow | undefined): boolean {
  if (freshRow === undefined) return false;
  return located.by === "id" ? freshRow.id === snapshotRow.id : freshRow.key === snapshotRow.key;
}

/**
 * Verifică și scrie pentru o comandă. Nimic nu se scrie înainte ca fiecare celulă L să fie recitită și să aibă valoarea de la
 * care pornește schimbarea (sau pe cea nouă); după scriere, L se recitește. Erorile foii devin `failed` cu un cod fără text liber.
 */
async function writeForOrder(
  client: StatusSheetClient,
  snapshot: StatusSheetSnapshot,
  write: ClaimedWrite,
  order: OrderLookup,
): Promise<Verdict> {
  const located = locateRows(snapshot, order);
  if (located.rows.length === 0) return { kind: "failed", code: "sheet_rows_not_found" };
  const first = Math.min(...located.rows.map((row) => row.row));
  const last = Math.max(...located.rows.map((row) => row.row));
  const fromKey = lookupKey(write.from_legacy_status);
  const toKey = lookupKey(write.to_legacy_status);

  try {
    // Citirea de verificare, imediat înainte de scriere: citirea din snapshot poate fi veche.
    const fresh = await client.readRows(write.page, snapshot.layout, first, last);
    for (const row of located.rows) {
      if (!sameIdentity(located, row, fresh[row.row - first])) return { kind: "failed", code: "sheet_rows_moved" };
    }
    const toWrite: number[] = [];
    for (const row of located.rows) {
      const current = fresh[row.row - first]!;
      const value = lookupKey(current.status);
      if (value === toKey) continue;
      if (value === fromKey) toWrite.push(row.row);
      else return { kind: "conflict", sheetValue: current.status };
    }
    if (toWrite.length === 0) return { kind: "written" };

    // O celulă L cu formulă nu se suprascrie (ca în writerul formularului: nicio celulă care începe cu "=" nu se scrie).
    const formulas = await client.readFormulaRows(write.page, first, last);
    if (toWrite.some((row) => formulas.has(row))) return { kind: "conflict", sheetValue: FORMULA_CELL_VALUE };

    await client.writeStatuses(write.page, toWrite, write.to_legacy_status);

    const confirmed = await client.readRows(write.page, snapshot.layout, first, last);
    const allWritten = located.rows.every((row) => {
      const current = confirmed[row.row - first];
      return sameIdentity(located, row, current) && lookupKey(current!.status) === toKey;
    });
    return allWritten ? { kind: "written" } : { kind: "failed", code: "sheet_write_not_confirmed" };
  } catch (error) {
    return { kind: "failed", code: describeSheetError(error) };
  }
}

/* ------------------------------------------------------------------------------------------------
 * Marcarea rezultatului
 * ---------------------------------------------------------------------------------------------- */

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

/** Rândurile se închid numai dacă le ține încă acest proces (`writing`): unul reluat de altcineva nu se mai atinge. */
async function markWritten(pool: Pool, write: ClaimedWrite): Promise<void> {
  await pool.query(
    `UPDATE crm_status_sheet_writes SET status = 'written', last_error = NULL, updated_at = now()
     WHERE id = $1 AND status = 'writing'`,
    [write.id],
  );
}

async function markConflict(pool: Pool, write: ClaimedWrite, sheetValue: string): Promise<void> {
  await inTransaction(pool, async (client) => {
    const updated = await client.query(
      `UPDATE crm_status_sheet_writes SET status = 'conflict', last_error = $2, updated_at = now()
       WHERE id = $1 AND status = 'writing'`,
      [write.id, `${STATUS_CONFLICT_ERROR_PREFIX}${sanitizeSheetStatus(sheetValue)}`],
    );
    if (updated.rowCount !== 1) return;
    await raiseException(
      client,
      write.order_id,
      CRM_STATUS_EXCEPTION_CODES.sheetConflict,
      "Statusul din foaia CRM diferă de cel din CRM; nu s-a scris nimic în foaie. Verifică rândul comenzii în foaie.",
    );
  });
}

/** Încercare eșuată: se numără; la a cincea rândul trece la `needs_operator`, cu excepție. Întoarce starea nouă. */
async function markFailed(pool: Pool, write: ClaimedWrite, code: string): Promise<"pending" | "needs_operator"> {
  return inTransaction(pool, async (client) => {
    const updated = await client.query<{ status: "pending" | "needs_operator" }>(
      `UPDATE crm_status_sheet_writes
       SET attempts = attempts + 1,
           status = CASE WHEN attempts + 1 >= $3::int THEN 'needs_operator' ELSE 'pending' END,
           last_error = $2,
           updated_at = now()
       WHERE id = $1 AND status = 'writing'
       RETURNING status`,
      [write.id, code, MAX_STATUS_WRITE_ATTEMPTS],
    );
    const status = updated.rows[0]?.status ?? "pending";
    if (status === "needs_operator") {
      await raiseException(
        client,
        write.order_id,
        CRM_STATUS_EXCEPTION_CODES.sheetWriteExhausted,
        `Statusul nu a putut fi scris în foaia CRM după ${MAX_STATUS_WRITE_ATTEMPTS} încercări (rândul comenzii nu s-a găsit sau foaia nu răspunde); actualizează statusul manual în foaie.`,
      );
    }
    return status;
  });
}

/**
 * Scrie în foaie schimbările de status din coadă (`pending`, plus cele rămase `writing` de mai mult de
 * `STALE_SHEET_CLAIM_MINUTES`). Rândurile paginilor fără foaie configurată în acest proces rămân neatinse. Foaia se citește
 * numai dacă există ce scrie, o dată pe rulare pentru fiecare pagină.
 */
export async function syncStatusWrites(
  pool: Pool,
  client: StatusSheetClient,
  options: { limit?: number } = {},
): Promise<StatusSyncReport> {
  const configured = CRM_PAGES.filter((page) => client.isConfigured(page));
  const report: StatusSyncReport = { attempted: 0, written: 0, conflict: 0, retry: 0, needsOperator: 0, skipped: 0 };

  const left = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM crm_status_sheet_writes WHERE status = 'pending' AND NOT (page = ANY($1::text[]))`,
    [configured],
  );
  report.skipped = left.rows[0]?.count ?? 0;
  if (configured.length === 0) return report;

  const claimed = await claimWrites(pool, configured, options.limit ?? STATUS_SYNC_BATCH_LIMIT);
  const byPage = new Map<CrmPage, ClaimedWrite[]>();
  for (const write of claimed) byPage.set(write.page, [...(byPage.get(write.page) ?? []), write]);

  for (const [page, writes] of byPage) {
    let snapshot: StatusSheetSnapshot | undefined;
    let snapshotFailure = "sheet_write_failed";
    try {
      snapshot = await client.readSnapshot(page);
    } catch (error) {
      snapshotFailure = describeSheetError(error);
    }

    for (const write of writes) {
      report.attempted += 1;
      // Comanda se caută în baza de date înainte de a atinge foaia: o eroare de bază de date nu se înregistrează ca eșec al foii
      // (rândul rămâne `writing` și se reia după `STALE_SHEET_CLAIM_MINUTES`).
      const order = await lookupOrder(pool, write);
      const verdict: Verdict =
        snapshot === undefined ? { kind: "failed", code: snapshotFailure } : await writeForOrder(client, snapshot, write, order);

      if (verdict.kind === "written") {
        await markWritten(pool, write);
        report.written += 1;
      } else if (verdict.kind === "conflict") {
        await markConflict(pool, write, verdict.sheetValue);
        report.conflict += 1;
      } else if ((await markFailed(pool, write, verdict.code)) === "needs_operator") {
        report.needsOperator += 1;
      } else {
        report.retry += 1;
      }
    }
  }
  return report;
}
