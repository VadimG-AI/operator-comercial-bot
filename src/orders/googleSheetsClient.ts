import { google, type sheets_v4 } from "googleapis";
import { GOOGLE_SHEETS_TIMEOUT_MS } from "../external/timeouts.js";

import type { ValidOrder } from "./types.js";

export interface SheetOrder {
  externalKey: string;
  rowNumbers: number[];
}

export interface GoogleSheetsClient {
  findByExternalKey(key: string): Promise<SheetOrder | null>;
  appendOrder(order: ValidOrder): Promise<{ rowNumbers: number[] }>;
}

function normalizeHeader(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const CRM_POSITIONAL_HEADERS = new Map<number, string>([
  [5, "adresa"],
  [7, "articol"],
  [8, "culoare"],
]);

export function normalizeSheetHeaders(raw: readonly unknown[]): string[] {
  const normalized = raw.map(normalizeHeader);
  const isDocumentedCrmContract =
    normalized.length >= 21 &&
    normalized[0] === "data" &&
    normalized[1] === "id" &&
    normalized[2] === "sursa" &&
    normalized[3] === "nume_prenume" &&
    normalized[4] === "tel" &&
    normalized[6] === "denumire" &&
    normalized[9] === "nr_buc" &&
    normalized[10] === "pret" &&
    normalized[19] === "external_key" &&
    normalized[20] === "operator";

  if (isDocumentedCrmContract) {
    for (const [index, name] of CRM_POSITIONAL_HEADERS) {
      if (normalized[index] === "") normalized[index] = name;
    }
  }

  const seen = new Map<string, number>();
  return normalized.map((base) => {
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    if (base === "coment" && occurrence === 2) return "coment_manager";
    return base;
  });
}

// Exportată pentru writerul CRM (B05 pas 3); logica rămâne neschimbată.
export function columnName(index: number): string {
  let value = index + 1;
  let result = "";
  while (value > 0) {
    value -= 1;
    result = String.fromCharCode(65 + (value % 26)) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

function firstRowNumber(updatedRange: string | null | undefined): number | null {
  const match = updatedRange?.match(/![A-Z]+(\d+):/i);
  return match === undefined || match === null ? null : Number(match[1]);
}

// Textul venit de la client se scrie cu USER_ENTERED; o valoare care începe cu = + - @
// ar deveni formulă (de ex. =IMPORTDATA(...)) și ar putea scoate date din foaie.
// Apostroful o păstrează ca text. Numerele și telefoanele reale rămân neschimbate (audit I-2).
const PHONE_OR_NUMBER = /^\+?\d[\d\s().-]*$/u;
const FORMULA_START = /^[=+\-@\t\r]/u;

export function neutralizeSheetText(value: string | number): string | number {
  if (typeof value !== "string") return value;
  if (PHONE_OR_NUMBER.test(value)) return value;
  return FORMULA_START.test(value) ? `'${value}` : value;
}

export class GoogleSheetsApiClient implements GoogleSheetsClient {
  private readonly sheets: sheets_v4.Sheets;

  constructor(
    private readonly spreadsheetId: string,
    private readonly sheetName: string,
    credentialPath: string,
  ) {
    const auth = new google.auth.GoogleAuth({
      keyFile: credentialPath,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    this.sheets = google.sheets({ version: "v4", auth, timeout: GOOGLE_SHEETS_TIMEOUT_MS });
  }

  private async headers(): Promise<string[]> {
    const response = await this.sheets.spreadsheets.values.get({
      spreadsheetId: this.spreadsheetId,
      range: `'${this.sheetName.replaceAll("'", "''")}'!1:1`,
    });
    return normalizeSheetHeaders(response.data.values?.[0] ?? []);
  }

  async findByExternalKey(key: string): Promise<SheetOrder | null> {
    const headers = await this.headers();
    const keyIndex = headers.indexOf("external_key");
    if (keyIndex < 0) {
      throw new Error("sheet_missing_external_key_header");
    }
    const column = columnName(keyIndex);
    const response = await this.sheets.spreadsheets.values.get({
      spreadsheetId: this.spreadsheetId,
      range: `'${this.sheetName.replaceAll("'", "''")}'!${column}2:${column}`,
    });
    const rowNumbers: number[] = [];
    (response.data.values ?? []).forEach((row, index) => {
      if (String(row[0] ?? "") === key) rowNumbers.push(index + 2);
    });
    return rowNumbers.length === 0 ? null : { externalKey: key, rowNumbers };
  }

  async appendOrder(order: ValidOrder): Promise<{ rowNumbers: number[] }> {
    const headers = await this.headers();
    const required = [
      "data",
      "nume_prenume",
      "tel",
      "adresa",
      "denumire",
      "articol",
      "nr_buc",
      "pret",
      "statut",
      "pagina",
      "suma",
      "external_key",
      "operator",
    ];
    const missing = required.filter((header) => !headers.includes(header));
    if (missing.length > 0) {
      throw new Error(`sheet_missing_headers:${missing.join(",")}`);
    }

    const values = order.items.map((item) => {
      const fields: Record<string, string | number> = {
        data: order.createdAt.toISOString().slice(0, 10),
        sursa: order.source,
        nume_prenume: order.customerName,
        tel: order.phone,
        adresa: order.address,
        denumire: item.productName,
        articol: item.sku,
        nr_buc: item.quantity,
        pret: item.unitPrice,
        statut: "19. Inregistrat",
        suma: item.offerTotal,
        pagina: "Skin",
        external_key: order.externalKey,
        operator: order.operator,
      };
      return headers.map((header) => neutralizeSheetText(fields[header] ?? ""));
    });

    const lastColumn = columnName(headers.length - 1);
    const response = await this.sheets.spreadsheets.values.append({
      spreadsheetId: this.spreadsheetId,
      range: `'${this.sheetName.replaceAll("'", "''")}'!A:${lastColumn}`,
      valueInputOption: "USER_ENTERED",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values },
    });
    const start = firstRowNumber(response.data.updates?.updatedRange);
    if (start === null) {
      const reconciled = await this.findByExternalKey(order.externalKey);
      if (reconciled === null) throw new Error("sheet_append_receipt_missing");
      return { rowNumbers: reconciled.rowNumbers };
    }
    return { rowNumbers: values.map((_, index) => start + index) };
  }
}
