/**
 * B05 pas 2: de unde vin rândurile foii `Precomenzi`.
 *  (a) Google Sheets API cu contul de serviciu, numai citire (`values.get`, FORMATTED_VALUE);
 *  (b) fișier CSV local, pentru teste și pentru repetiții fără acces la foile reale.
 * Ambele întorc matricea de celule ca text, cu antetul pe primul rând.
 */
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { CrmKey } from "./crmSheetRows.js";

/** Foile CRM-urilor: `Precomenzi` (gid 0) din fiecare fișier. Identificatorii nu sunt secrete; accesul îl dă contul de serviciu. */
export const CRM_SPREADSHEETS: Readonly<Record<CrmKey, { spreadsheetId: string; name: string }>> = {
  skin: { spreadsheetId: "1YSd-DbGnzMH2Fg90zEEs3iFY8fAJmG1OsgXe4D3DdyY", name: "CRM Trend Spot" },
  online: { spreadsheetId: "1Df6LNl5EuB1-ispL9cUWEkK22tgyo4nf_a7MayTA78Q", name: "Trend Spot CRM Diana" },
};

export const CRM_SHEET_RANGE = "Precomenzi!A:U";

/** Importul numai citește foile: tokenul nu poate scrie nici dacă contul de serviciu e editor. */
export const SHEETS_READONLY_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";

/** O citire completă a foii e mai mare decât apelurile obișnuite ale vânzătorului (20 s). */
export const CRM_SHEETS_TIMEOUT_MS = 60_000;

export interface CrmSheetSource {
  readonly kind: "csv" | "sheets";
  /** Adevărat dacă sursa poate da ambele CRM-uri (Google sau un director CSV), deci `--crm all` are sens. */
  readonly coversAllCrms: boolean;
  read(crm: CrmKey): Promise<string[][]>;
}

/**
 * CSV (RFC 4180): câmpuri între ghilimele, ghilimele duble ca escape, linii noi în câmpuri.
 * Un rând fără conținut devine `[""]`. BOM-ul de la început se ignoră.
 */
export function parseCsv(text: string): string[][] {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let started = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source.charAt(index);
    if (inQuotes) {
      if (char === '"') {
        if (source.charAt(index + 1) === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      started = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
      started = true;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source.charAt(index + 1) === "\n") index += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      started = false;
    } else {
      field += char;
      started = true;
    }
  }
  if (inQuotes) throw new Error("csv_unterminated_quote");
  if (started || field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

/**
 * Sursa CSV. `location` e un fișier (o singură foaie, deci un singur CRM) sau un director cu
 * `skin.csv` și `online.csv` (ambele CRM-uri).
 */
export async function createCsvSource(location: string): Promise<CrmSheetSource> {
  const isDirectory = (await stat(location)).isDirectory();
  return {
    kind: "csv",
    coversAllCrms: isDirectory,
    async read(crm) {
      const file = isDirectory ? join(location, `${crm}.csv`) : location;
      return parseCsv(await readFile(file, "utf8"));
    },
  };
}

/** Partea din clientul Google Sheets de care are nevoie importul; permite un client fals în teste. */
export interface SheetsValuesReader {
  spreadsheets: {
    values: {
      get(params: {
        spreadsheetId: string;
        range: string;
        valueRenderOption: string;
      }): Promise<{ data: { values?: unknown[][] | null | undefined } }>;
    };
  };
}

export interface GoogleSheetsSourceOptions {
  /** Calea fișierului cu cheia contului de serviciu (nu se citește aici, o citește biblioteca Google). */
  credentialsFile?: string | undefined;
  /** Client deja construit (teste). Dacă lipsește, se creează unul real cu `credentialsFile`. */
  sheets?: SheetsValuesReader | undefined;
  /**
   * Foile de citit, când nu sunt cele din `CRM_SPREADSHEETS` (de ex. o copie a CRM-ului pe staging, aceeași foaie
   * în care scrie formularul: `CRM_SKIN_SHEET_ID` / `CRM_ONLINE_SHEET_ID`). Un CRM fără intrare rămâne pe foaia lui.
   */
  spreadsheetIds?: Partial<Record<CrmKey, string | undefined>> | undefined;
}

export async function createGoogleSheetsSource(
  options: GoogleSheetsSourceOptions,
): Promise<CrmSheetSource> {
  let reader = options.sheets;
  if (reader === undefined) {
    if (options.credentialsFile === undefined) {
      throw new Error("Lipsește GOOGLE_SERVICE_ACCOUNT_FILE: fără contul de serviciu nu pot citi foile.");
    }
    // Încărcarea bibliotecii Google durează; se face numai când se citește cu adevărat din Google.
    const { google } = await import("googleapis");
    const auth = new google.auth.GoogleAuth({
      keyFile: options.credentialsFile,
      scopes: [SHEETS_READONLY_SCOPE],
    });
    reader = google.sheets({ version: "v4", auth, timeout: CRM_SHEETS_TIMEOUT_MS }) as unknown as SheetsValuesReader;
  }
  const sheets = reader;
  return {
    kind: "sheets",
    coversAllCrms: true,
    async read(crm) {
      const response = await sheets.spreadsheets.values.get({
        spreadsheetId: options.spreadsheetIds?.[crm] ?? CRM_SPREADSHEETS[crm].spreadsheetId,
        range: CRM_SHEET_RANGE,
        valueRenderOption: "FORMATTED_VALUE",
      });
      return (response.data.values ?? []).map((row) =>
        row.map((value) => (value === null || value === undefined ? "" : String(value))),
      );
    },
  };
}
