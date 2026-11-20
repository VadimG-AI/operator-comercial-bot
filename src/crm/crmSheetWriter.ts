/**
 * B05 pas 3: scrierea comenzilor din formularul „Comandă nouă” în foaia `Precomenzi` a CRM-ului paginii.
 *
 * Citirea antetului, verificarea coloanelor și recunoașterea unui rând deja scris după `External key` sunt cele ale
 * vânzătorului AI (`src/orders/googleSheetsClient.ts`). Scrierea nu folosește `values.append`: sub date, CRM-urile au
 * rânduri goale pregătite cu formule (Online în coloana P `suma`, Skin în G `Denumire` și în P), iar `append` le vedea
 * ca ocupate și scria sub ele (incidentul din 09.11: o comandă a ajuns cu 46 de rânduri goale deasupra). De aceea, pentru
 * AMBELE CRM-uri:
 *  1. rândul liber se caută numai după coloanele A..O (primul rând după ultimul care are ceva în A..O); un rând cu text
 *     doar după O (de ex. în `External key`) nu se socotește ocupat;
 *  2. pentru rândurile alese se citesc coloanele A..U cu `valueRenderOption: FORMULA`; nicio celulă care începe cu `=`
 *     nu se suprascrie, în nicio coloană (în Skin și `Denumire` din G are formulă, calculată din `Articol`; în ambele CRM-uri
 *     și `suma` din P). Formatul formulelor diferă de la un CRM la altul, deci contează numai că începe cu `=`;
 *  3. se scriu cu `values.batchUpdate` (USER_ENTERED) numai celulele A..O, `suma`, `External key` și `Operator`, după antet,
 *     fără cele cu formulă; nicio altă coloană nu se atinge;
 *  4. după scriere se recitește `External key` pe fiecare rând: dacă nu e al comenzii (altcineva a scris în același rând
 *     între timp), nu se suprascrie a doua oară, ci se aruncă `sheet_write_conflict:<rânduri>`. Reîncercarea caută întâi
 *     rândul după `External key` (`findByExternalKey`), deci un rând deja scris nu se dublează.
 * `values.batchUpdate` nu adaugă rânduri: dacă rândul ales e dincolo de grilă, foaia se mărește cu `appendDimension` și
 * scrierea se reia o dată. Scrierile din același proces în aceeași foaie merg pe rând, ca două comenzi să nu aleagă
 * același prim rând liber.
 *
 * ID-ul `S`/`D` nu se generează aici: îl pune scriptul foii, iar importul leagă rândul de comandă după `External key`.
 * Vânzătorul AI rămâne neatins: `appendOrder` din `googleSheetsClient.ts` nu se schimbă.
 */
import { google } from "googleapis";

import { GOOGLE_SHEETS_TIMEOUT_MS } from "../external/timeouts.js";
import { columnName, neutralizeSheetText, normalizeSheetHeaders } from "../orders/googleSheetsClient.js";
import {
  CRM_FORM_BASE_COLUMN_COUNT,
  CRM_FORM_LEGACY_STATUS,
  CRM_SHEET_PAGE_VALUE,
  SHEET_WRITE_CONFLICT_CODE,
} from "./crmFormConstants.js";
import type { CrmPage } from "./permissions.js";

/** Foaia din fiecare CRM în care scrie formularul: aceeași pe care o citește importul. */
export const CRM_FORM_SHEET_NAME = "Precomenzi";

/**
 * Antetele fără de care nu se scrie nimic. `culoare` lipsește intenționat: formularul nu are variante, iar
 * celula se completează numai dacă foaia are coloana. CRM-ul Online trebuie completat de proprietar cu
 * `External key` și `Operator` înainte de producție.
 */
export const CRM_FORM_REQUIRED_HEADERS = [
  "data",
  "sursa",
  "nume_prenume",
  "tel",
  "adresa",
  "denumire",
  "articol",
  "nr_buc",
  "pret",
  "statut",
  "livrat",
  "pagina",
  "coment",
  "suma",
  "external_key",
  "operator",
] as const;

export interface CrmFormSheetLine {
  productName: string;
  sku: string;
  variant: string | null;
  quantity: number;
  /** Prețul pe bucată (coloana `Pret`). */
  unitPrice: number;
  /** Totalul liniei (coloana `suma`): totalul exact al ofertei din catalog sau cantitate × preț. */
  lineTotal: number;
}

export interface CrmFormSheetOrder {
  page: CrmPage;
  /** `crm_form:<orders.id>`: o recunoaște importul, care leagă rândul de comandă. */
  externalKey: string;
  occurredAt: Date;
  /** Litera din coloana `Sursa`. */
  source: string;
  customerName: string;
  phone: string;
  address: string;
  /** Curierul brut din coloana `Livrat`: `NP adresa`, `NP of`, `Posta` sau `Victor`. */
  courierRaw: string;
  comment: string | null;
  /** Utilizatorul care a creat comanda (coloana `Operator`). */
  operator: string;
  lines: readonly CrmFormSheetLine[];
}

export interface CrmSheetWriter {
  /** Adevărat când pagina are foaia configurată (ID-ul foii și contul de serviciu). */
  isConfigured(page: CrmPage): boolean;
  /**
   * Adevărat când pagina are ID-ul foii, chiar fără contul de serviciu în acest proces. Pe staging API-ul nu are
   * acces la internet: comanda se salvează, iar rândul îl scrie bucla `crm:import --loop`, care are acces.
   */
  hasSheetId(page: CrmPage): boolean;
  findByExternalKey(page: CrmPage, externalKey: string): Promise<{ rowNumbers: number[] } | null>;
  /**
   * Scrie rândurile comenzii (câte unul pe linie) la primul loc liber din foaie și întoarce numerele lor. Aruncă
   * `sheet_write_conflict:<rânduri>` dacă, la recitire, `External key` al unui rând nu e al comenzii.
   */
  appendOrder(page: CrmPage, order: CrmFormSheetOrder): Promise<{ rowNumbers: number[] }>;
}

/** Partea din clientul Google Sheets de care are nevoie writerul; permite un client fals în teste. */
export interface CrmSheetsApi {
  spreadsheets: {
    /** Metadatele foii (id-ul filei și numărul de rânduri ale grilei), numai când o scriere iese din grilă. */
    get(params: { spreadsheetId: string; fields?: string }): Promise<{
      data: {
        sheets?: Array<{
          properties?:
            | {
                sheetId?: number | null | undefined;
                title?: string | null | undefined;
                gridProperties?: { rowCount?: number | null | undefined } | null | undefined;
              }
            | null
            | undefined;
        }> | null | undefined;
      };
    }>;
    batchUpdate(params: {
      spreadsheetId: string;
      requestBody: {
        requests: Array<{ appendDimension: { sheetId: number; dimension: "ROWS"; length: number } }>;
      };
    }): Promise<unknown>;
    values: {
      get(params: {
        spreadsheetId: string;
        range: string;
        valueRenderOption?: "FORMATTED_VALUE" | "FORMULA";
      }): Promise<{ data: { values?: unknown[][] | null | undefined } }>;
      batchUpdate(params: {
        spreadsheetId: string;
        requestBody: {
          valueInputOption: "USER_ENTERED";
          data: Array<{ range: string; values: Array<Array<string | number>> }>;
        };
      }): Promise<unknown>;
    };
  };
}

const SHEET_DATE_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Chisinau",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Data comenzii în foaie (AAAA-LL-ZZ, ca la vânzătorul AI; foaia o afișează în formatul coloanei). Se ia în fusul
 * Chișinăului, același cu al importului, ca data din foaie să nu mute `occurred_at` al comenzii.
 */
export function formatSheetDate(value: Date): string {
  return SHEET_DATE_FORMAT.format(value);
}

/** Antetele cerute de formular care lipsesc din foaie (antetul normalizat, ca la `normalizeSheetHeaders`). */
export function missingCrmFormHeaders(headers: readonly string[]): string[] {
  return CRM_FORM_REQUIRED_HEADERS.filter((header) => !headers.includes(header));
}

/** Rândurile de scris în foaie, în ordinea antetului, câte unul pe linie de comandă. Textul trece prin `neutralizeSheetText`. */
export function buildCrmFormSheetRows(
  headers: readonly string[],
  order: CrmFormSheetOrder,
): Array<Array<string | number>> {
  return order.lines.map((line) => {
    const fields: Record<string, string | number> = {
      data: formatSheetDate(order.occurredAt),
      sursa: order.source,
      nume_prenume: order.customerName,
      tel: order.phone,
      adresa: order.address,
      denumire: line.productName,
      articol: line.sku,
      culoare: line.variant ?? "",
      nr_buc: line.quantity,
      pret: line.unitPrice,
      statut: CRM_FORM_LEGACY_STATUS,
      livrat: order.courierRaw,
      pagina: CRM_SHEET_PAGE_VALUE[order.page],
      coment: order.comment ?? "",
      suma: line.lineTotal,
      external_key: order.externalKey,
      operator: order.operator,
    };
    return headers.map((header) => neutralizeSheetText(fields[header] ?? ""));
  });
}

/** Grupează indicii de coloană consecutivi: [0..14, 19, 20] devine două intervale. */
function contiguousRuns(indexes: readonly number[]): Array<{ from: number; to: number }> {
  const runs: Array<{ from: number; to: number }> = [];
  for (const index of indexes) {
    const last = runs[runs.length - 1];
    if (last !== undefined && index === last.to + 1) last.to = index;
    else runs.push({ from: index, to: index });
  }
  return runs;
}

/** `true` pentru eroarea Google „Range (...) exceeds grid limits”: scrierea a ieșit din grila foii. */
function isGridLimitError(error: unknown): boolean {
  return error instanceof Error && /exceeds grid limits/i.test(error.message);
}

/**
 * Scrierile în aceeași foaie, din acest proces, se fac pe rând. Fără asta, două comenzi salvate aproape deodată ar
 * citi același „prim rând liber” și a doua ar suprascrie prima. Între procese (serverul și bucla de reîncercare)
 * protecția rămâne recitirea de după scriere.
 */
const sheetQueues = new Map<string, Promise<unknown>>();

async function inSheetQueue<T>(spreadsheetId: string, work: () => Promise<T>): Promise<T> {
  const previous = sheetQueues.get(spreadsheetId) ?? Promise.resolve();
  const run = previous.then(work);
  // Coada merge mai departe și după o scriere eșuată.
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  sheetQueues.set(spreadsheetId, tail);
  try {
    return await run;
  } finally {
    if (sheetQueues.get(spreadsheetId) === tail) sheetQueues.delete(spreadsheetId);
  }
}

function quotedSheet(sheetName: string): string {
  return `'${sheetName.replaceAll("'", "''")}'`;
}

export function createCrmSheetWriter(options: {
  /** Foaia fiecărei pagini; o pagină fără ID nu e configurată. */
  spreadsheetIds: Partial<Record<CrmPage, string | undefined>>;
  /** Clientul Google; fără el nicio pagină nu e configurată. */
  sheets: CrmSheetsApi | undefined;
  sheetName?: string;
}): CrmSheetWriter {
  const sheetName = options.sheetName ?? CRM_FORM_SHEET_NAME;
  const quoted = quotedSheet(sheetName);

  function target(page: CrmPage): { api: CrmSheetsApi; spreadsheetId: string } {
    const spreadsheetId = options.spreadsheetIds[page];
    if (options.sheets === undefined || spreadsheetId === undefined || spreadsheetId === "") {
      throw new Error(`sheet_not_configured:${page}`);
    }
    return { api: options.sheets, spreadsheetId };
  }

  /** Antetul foii, validat: dacă lipsește vreuna din coloanele cerute, nu se scrie și nu se caută nimic. */
  async function validatedHeaders(page: CrmPage): Promise<{
    api: CrmSheetsApi;
    spreadsheetId: string;
    headers: string[];
  }> {
    const { api, spreadsheetId } = target(page);
    const response = await api.spreadsheets.values.get({ spreadsheetId, range: `${quoted}!1:1` });
    const headers = normalizeSheetHeaders(response.data.values?.[0] ?? []);
    const missing = missingCrmFormHeaders(headers);
    if (missing.length > 0) throw new Error(`sheet_missing_headers:${missing.join(",")}`);
    return { api, spreadsheetId, headers };
  }

  async function findRows(
    api: CrmSheetsApi,
    spreadsheetId: string,
    headers: readonly string[],
    externalKey: string,
  ): Promise<{ rowNumbers: number[] } | null> {
    const column = columnName(headers.indexOf("external_key"));
    const response = await api.spreadsheets.values.get({ spreadsheetId, range: `${quoted}!${column}2:${column}` });
    const rowNumbers: number[] = [];
    (response.data.values ?? []).forEach((row, index) => {
      if (String(row[0] ?? "") === externalKey) rowNumbers.push(index + 2);
    });
    return rowNumbers.length === 0 ? null : { rowNumbers };
  }

  /** Primul rând de după ultimul care are ceva în A..O (antetul e rândul 1). Coloana P și cele de după O nu contează. */
  async function firstFreeRow(api: CrmSheetsApi, spreadsheetId: string): Promise<number> {
    const lastColumn = columnName(CRM_FORM_BASE_COLUMN_COUNT - 1);
    const response = await api.spreadsheets.values.get({ spreadsheetId, range: `${quoted}!A:${lastColumn}` });
    const rows = response.data.values ?? [];
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      if ((rows[index] ?? []).some((cell) => String(cell ?? "") !== "")) return index + 2;
    }
    return 2;
  }

  /**
   * Pentru fiecare rând ales: coloanele (după poziție) care au formulă, între A și `lastIndex` (ultima coloană scrisă).
   * Rândurile de după sfârșitul grilei nu există, deci nu au formule.
   */
  async function formulaColumns(
    api: CrmSheetsApi,
    spreadsheetId: string,
    first: number,
    last: number,
    lastIndex: number,
  ): Promise<Array<Set<number>>> {
    let values: unknown[][] = [];
    try {
      const response = await api.spreadsheets.values.get({
        spreadsheetId,
        range: `${quoted}!A${first}:${columnName(lastIndex)}${last}`,
        valueRenderOption: "FORMULA",
      });
      values = response.data.values ?? [];
    } catch (error) {
      if (!isGridLimitError(error)) throw error;
    }
    return Array.from({ length: last - first + 1 }, (_, offset) => {
      const columns = new Set<number>();
      (values[offset] ?? []).forEach((cell, index) => {
        if (typeof cell === "string" && cell.trimStart().startsWith("=")) columns.add(index);
      });
      return columns;
    });
  }

  /**
   * Intervalele de scris pentru un rând: A..O, `suma`, `External key` și `Operator`, fără celulele care au formulă
   * (de ex. G și P ajung în intervale separate: A..F, H..O, T..U).
   */
  function rangesOfRow(
    headers: readonly string[],
    cells: ReadonlyArray<string | number>,
    rowNumber: number,
    formulaColumns: ReadonlySet<number>,
  ): Array<{ range: string; values: Array<Array<string | number>> }> {
    const indexes = new Set<number>();
    for (let column = 0; column < CRM_FORM_BASE_COLUMN_COUNT; column += 1) indexes.add(column);
    indexes.add(headers.indexOf("suma"));
    indexes.add(headers.indexOf("external_key"));
    indexes.add(headers.indexOf("operator"));
    for (const column of formulaColumns) indexes.delete(column);
    return contiguousRuns([...indexes].sort((a, b) => a - b)).map((run) => ({
      range: `${quoted}!${columnName(run.from)}${rowNumber}:${columnName(run.to)}${rowNumber}`,
      values: [Array.from({ length: run.to - run.from + 1 }, (_, offset) => cells[run.from + offset] ?? "")],
    }));
  }

  /** `values.batchUpdate` nu adaugă rânduri: foaia se mărește exact cât lipsește până la ultimul rând de scris. */
  async function growGrid(api: CrmSheetsApi, spreadsheetId: string, lastRow: number): Promise<void> {
    const metadata = await api.spreadsheets.get({
      spreadsheetId,
      fields: "sheets(properties(sheetId,title,gridProperties(rowCount)))",
    });
    const properties = metadata.data.sheets
      ?.map((candidate) => candidate.properties)
      .find((candidate) => candidate?.title === sheetName);
    const sheetId = properties?.sheetId;
    if (typeof sheetId !== "number") throw new Error("sheet_tab_not_found");
    const missing = lastRow - (properties?.gridProperties?.rowCount ?? 0);
    if (missing > 0) {
      await api.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ appendDimension: { sheetId, dimension: "ROWS", length: missing } }] },
      });
    }
  }

  /** `External key` pe fiecare rând scris trebuie să fie al comenzii; altfel altcineva a scris în același rând. */
  async function confirmRows(
    api: CrmSheetsApi,
    spreadsheetId: string,
    keyColumn: string,
    first: number,
    count: number,
    externalKey: string,
  ): Promise<void> {
    const response = await api.spreadsheets.values.get({
      spreadsheetId,
      range: `${quoted}!${keyColumn}${first}:${keyColumn}${first + count - 1}`,
    });
    const values = response.data.values ?? [];
    const foreign: number[] = [];
    for (let offset = 0; offset < count; offset += 1) {
      if (String(values[offset]?.[0] ?? "") !== externalKey) foreign.push(first + offset);
    }
    if (foreign.length > 0) throw new Error(`${SHEET_WRITE_CONFLICT_CODE}:${foreign.join(",")}`);
  }

  return {
    isConfigured(page) {
      const spreadsheetId = options.spreadsheetIds[page];
      return options.sheets !== undefined && spreadsheetId !== undefined && spreadsheetId !== "";
    },

    hasSheetId(page) {
      const spreadsheetId = options.spreadsheetIds[page];
      return spreadsheetId !== undefined && spreadsheetId !== "";
    },

    async findByExternalKey(page, externalKey) {
      const { api, spreadsheetId, headers } = await validatedHeaders(page);
      return findRows(api, spreadsheetId, headers, externalKey);
    },

    async appendOrder(page, order) {
      const { api, spreadsheetId, headers } = await validatedHeaders(page);
      const count = order.lines.length;
      if (count === 0) throw new Error("sheet_order_without_lines");
      const cells = buildCrmFormSheetRows(headers, order);
      const keyColumn = columnName(headers.indexOf("external_key"));
      // Ultima coloană scrisă: de aici până la A se caută formulele.
      const lastIndex = Math.max(
        CRM_FORM_BASE_COLUMN_COUNT - 1,
        headers.indexOf("suma"),
        headers.indexOf("external_key"),
        headers.indexOf("operator"),
      );

      return inSheetQueue(spreadsheetId, async () => {
        const first = await firstFreeRow(api, spreadsheetId);
        const last = first + count - 1;
        const formulas = await formulaColumns(api, spreadsheetId, first, last, lastIndex);
        const data = cells.flatMap((rowCells, offset) =>
          rangesOfRow(headers, rowCells, first + offset, formulas[offset] ?? new Set<number>()),
        );
        const write = (): Promise<unknown> =>
          api.spreadsheets.values.batchUpdate({
            spreadsheetId,
            requestBody: { valueInputOption: "USER_ENTERED", data },
          });
        try {
          await write();
        } catch (error) {
          if (!isGridLimitError(error)) throw error;
          await growGrid(api, spreadsheetId, last);
          await write();
        }
        await confirmRows(api, spreadsheetId, keyColumn, first, count, order.externalKey);
        return { rowNumbers: Array.from({ length: count }, (_, offset) => first + offset) };
      });
    },
  };
}

/** Clientul Google real, cu drept de scriere, pentru foile CRM. Cheia contului de serviciu o citește biblioteca Google. */
export function createGoogleCrmSheetsApi(credentialsFile: string): CrmSheetsApi {
  const auth = new google.auth.GoogleAuth({
    keyFile: credentialsFile,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth, timeout: GOOGLE_SHEETS_TIMEOUT_MS }) as unknown as CrmSheetsApi;
}

/** Writerul din configurația aplicației: fără ID-uri de foaie sau fără cont de serviciu nicio pagină nu e configurată. */
export function createCrmSheetWriterFromConfig(config: {
  googleServiceAccountFile?: string | undefined;
  crmSkinSheetId?: string | undefined;
  crmOnlineSheetId?: string | undefined;
}): CrmSheetWriter {
  const spreadsheetIds = { "Skin Look": config.crmSkinSheetId, Online: config.crmOnlineSheetId };
  const hasSheet = spreadsheetIds["Skin Look"] !== undefined || spreadsheetIds.Online !== undefined;
  return createCrmSheetWriter({
    spreadsheetIds,
    sheets:
      hasSheet && config.googleServiceAccountFile !== undefined
        ? createGoogleCrmSheetsApi(config.googleServiceAccountFile)
        : undefined,
  });
}
