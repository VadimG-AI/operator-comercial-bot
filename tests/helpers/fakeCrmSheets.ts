/**
 * Foi Google fictive pentru testele formularului „Comandă nouă” (B05 pas 3). Nicio cerere nu iese din proces.
 *
 * `createFakeSheets` oferă un singur client care se potrivește și cu writerul (`CrmSheetsApi`), și cu importul
 * (`SheetsValuesReader`): ce scrie formularul se vede la import, exact ca în Google. Imită:
 *  - `values.get` pentru `'Precomenzi'!1:1`, `A:O`, `A:U`, `T2:T`, `P5:P7`, `T5:T7`; valorile se întorc ca text
 *    (FORMATTED_VALUE; o formulă `=Jn*Kn` se afișează ca produsul, 0 pe rânduri goale) sau cu formulele
 *    (`valueRenderOption: FORMULA`). Celulele goale de la sfârșitul rândului și rândurile goale de la sfârșit lipsesc, ca în API;
 *  - `values.batchUpdate` / `values.update` cu USER_ENTERED: data ISO devine dată, textul numeric devine număr, `'` la
 *    început păstrează textul; fiecare cerere se păstrează în `writes`, ca testele să vadă exact ce celule s-au trimis;
 *  - limita grilei: o scriere dincolo de `gridRows` primește 400 „exceeds grid limits” (ca în Google), iar
 *    `spreadsheets.get` / `spreadsheets.batchUpdate` (`appendDimension`) o mărește;
 *  - scriptul foii care pune ID-ul `S`/`D` rândurilor cu `External key` și fără ID (`runIdScript`);
 *  - erori injectate (`failures`) pentru citiri și scrieri și cârlige pentru conflicte (`hooks`).
 */
import type { CrmSheetsApi } from "../../src/crm/crmSheetWriter.js";
import type { SheetsValuesReader } from "../../src/import/crmSheetSource.js";

/**
 * O formulă într-o celulă (nu text), în orice coloană: `{ formula: "=J5*K5" }`. `evaluate` dă ce afișează celula
 * (FORMATTED_VALUE) din rândul ei; fără el, `=Jn*Kn` se afișează ca produsul, iar orice altă formulă ca gol.
 */
export interface FakeFormula {
  formula: string;
  evaluate?: (row: readonly FakeCell[]) => string | number;
}
export type FakeCell = string | number | FakeFormula;

export interface FakeSheet {
  spreadsheetId: string;
  /** Titlul filei; implicit `Precomenzi`. */
  title?: string;
  sheetId?: number;
  /** Numărul de rânduri ale grilei, cu antetul (rândul 1). Lipsă = nelimitat. */
  gridRows?: number;
  /** Antetul exact cum e în foaie (rândul 1), cu celulele goale la pozițiile fără antet. */
  headers: string[];
  /** Rândurile de date (de la rândul 2), cu valorile tipizate. */
  rows: FakeCell[][];
}

export const SKIN_HEADERS = [
  "Data", "ID", "Sursa", "Nume Prenume", "Tel", "", "Denumire", "", "", "Nr. buc", "Pret", "Statut", "Livrat",
  "Pagina", "Coment", "suma", "STATUT MANAGER", "COMENT", "DATA APEL", "External key", "Operator",
];

/** CRM-ul Online așa cum e acum: fără `External key` și `Operator`. */
export const ONLINE_HEADERS_TODAY = [
  "Data", "ID", "Sursa", "Nume Prenume", "Tel", "Adresa", "Denumire", "Articol", "Culoare", "Nr. buc", "Pret",
  "Statut", "Livrat", "Pagina", "Coment", "suma", "STATUT MANAGER", "COMENT", "DATA APEL",
];

/** CRM-ul Online după ce proprietarul îi adaugă cele două coloane. */
export const ONLINE_HEADERS_READY = [...ONLINE_HEADERS_TODAY, "External key", "Operator"];

/** Un rând de comandă deja în foaie (completat în A..O, cu `suma` ca valoare), pentru a umple foaia de date. */
export function crmDataRow(id: string, name = "Client Existent"): FakeCell[] {
  return [
    "03.10.2026", id, "F", name, "+37360000001", "Str. Existentă 1", "Crema 24K Golden", "SD58031", "",
    1, 320, "1. Precomanda", "", "Skin", "", 320, "", "", "", "", "",
  ];
}

/** Rânduri pregătite și goale, cu `=Jn*Kn` în coloana P (CRM Online), începând de la rândul `firstRow`. */
export function preparedFormulaRows(firstRow: number, count: number): FakeCell[][] {
  return Array.from({ length: count }, (_, offset) => {
    const row: FakeCell[] = Array.from({ length: 16 }, () => "");
    row[15] = { formula: `=J${firstRow + offset}*K${firstRow + offset}` };
    return row;
  });
}

/**
 * Rânduri pregătite și goale ca în CRM Skin: formule în G (`Denumire`, căutată după `Articol` într-un tabel de prețuri)
 * și în P (`suma`), începând de la rândul `firstRow`. `namesBySku` e tabelul de prețuri: G afișează denumirea
 * articolului din H, iar P produsul cantitate × preț; pe rând gol amândouă se afișează goale.
 */
export function preparedSkinRows(
  firstRow: number,
  count: number,
  namesBySku: Readonly<Record<string, string>> = {},
): FakeCell[][] {
  return Array.from({ length: count }, (_, offset) => {
    const rowNumber = firstRow + offset;
    const row: FakeCell[] = Array.from({ length: 16 }, () => "");
    row[6] = {
      formula: `=IFERROR(VLOOKUP(H${rowNumber};Pret!$B$2:$C$1585;2;0))`,
      evaluate: (cells) => namesBySku[String(cells[7] ?? "")] ?? "",
    };
    row[15] = {
      formula: `=IF(J${rowNumber}="";"";J${rowNumber}*K${rowNumber})`,
      evaluate: (cells) => (cells[9] === undefined || cells[9] === "" ? "" : Number(cells[9]) * Number(cells[10] ?? 0)),
    };
    return row;
  });
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const NUMBER = /^-?\d+(\.\d+)?$/;

/** Ce face Google cu o valoare trimisă cu USER_ENTERED. */
function userEntered(value: string | number): FakeCell {
  if (typeof value === "number") return value;
  if (value.startsWith("'")) return value.slice(1);
  const date = ISO_DATE.exec(value);
  if (date !== null) return `${date[3]}.${date[2]}.${date[1]}`;
  if (NUMBER.test(value)) return Number(value);
  return value;
}

function columnIndex(letters: string): number {
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

function isFormula(cell: FakeCell | undefined): cell is FakeFormula {
  return typeof cell === "object" && cell !== null;
}

/** Ce arată foaia într-o celulă (FORMATTED_VALUE). Formulele: `evaluate`, sau `=Jn*Kn` ca produs (0 pe rând gol), sau gol. */
function display(cell: FakeCell | undefined, row: readonly FakeCell[]): string {
  if (cell === undefined) return "";
  if (isFormula(cell)) {
    if (cell.evaluate !== undefined) return String(cell.evaluate(row));
    if (!/^=J\d+\*K\d+$/.test(cell.formula)) return "";
    const product = Number(row[9] || 0) * Number(row[10] || 0);
    return String(Number.isNaN(product) ? 0 : product);
  }
  return String(cell);
}

/** Ce întoarce `valueRenderOption: FORMULA`: formulele ca text, restul neschimbat; un text care arată a formulă are `'` în față. */
function formulaView(cell: FakeCell | undefined): string | number {
  if (cell === undefined) return "";
  if (isFormula(cell)) return cell.formula;
  if (typeof cell === "string" && cell.startsWith("=")) return `'${cell}`;
  return cell;
}

function trimTrailingEmpty<T>(cells: T[]): T[] {
  const trimmed = [...cells];
  while (trimmed.length > 0 && String(trimmed[trimmed.length - 1]) === "") trimmed.pop();
  return trimmed;
}

type ParsedRange = { startRow: number; endRow: number | null; fromColumn: number; toColumn: number };

function parseRange(range: string): ParsedRange {
  const a1 = range.slice(range.lastIndexOf("!") + 1);
  let match: RegExpExecArray | null;
  if ((match = /^(\d+):(\d+)$/.exec(a1)) !== null) {
    return { startRow: Number(match[1]), endRow: Number(match[2]), fromColumn: 0, toColumn: Number.MAX_SAFE_INTEGER };
  }
  if ((match = /^([A-Z]+):([A-Z]+)$/.exec(a1)) !== null) {
    return { startRow: 1, endRow: null, fromColumn: columnIndex(match[1]!), toColumn: columnIndex(match[2]!) };
  }
  if ((match = /^([A-Z]+)(\d+):([A-Z]+)(\d*)$/.exec(a1)) !== null) {
    return {
      startRow: Number(match[2]),
      endRow: match[4] === "" ? null : Number(match[4]),
      fromColumn: columnIndex(match[1]!),
      toColumn: columnIndex(match[3]!),
    };
  }
  if ((match = /^([A-Z]+)(\d+)$/.exec(a1)) !== null) {
    return { startRow: Number(match[2]), endRow: Number(match[2]), fromColumn: columnIndex(match[1]!), toColumn: columnIndex(match[1]!) };
  }
  throw new Error(`fake: interval nesuportat ${range}`);
}

export interface FakeSheetsCall {
  method: "get" | "write" | "meta" | "grow";
  spreadsheetId: string;
  range: string;
  render?: string;
}

export interface FakeWrite {
  spreadsheetId: string;
  data: Array<{ range: string; values: Array<Array<string | number>> }>;
}

type GetParams = { spreadsheetId: string; range: string; valueRenderOption?: string };

/** Clientul fals: se potrivește cu `CrmSheetsApi` (writerul) și cu `SheetsValuesReader` (importul). */
export interface FakeSheetsApi {
  spreadsheets: {
    get(params: { spreadsheetId: string; fields?: string }): ReturnType<CrmSheetsApi["spreadsheets"]["get"]>;
    batchUpdate: CrmSheetsApi["spreadsheets"]["batchUpdate"];
    values: {
      get(params: GetParams): Promise<{ data: { values?: unknown[][] | null | undefined } }>;
      batchUpdate: CrmSheetsApi["spreadsheets"]["values"]["batchUpdate"];
      update(params: {
        spreadsheetId: string;
        range: string;
        valueInputOption: "USER_ENTERED";
        requestBody: { values: Array<Array<string | number>> };
      }): Promise<unknown>;
    };
  };
}

export function createFakeSheets(initial: FakeSheet[]) {
  const sheets = new Map(initial.map((sheet) => [sheet.spreadsheetId, sheet]));
  const calls: FakeSheetsCall[] = [];
  /** Câte apeluri viitoare să dea eroare: citiri (`get`) sau scrieri de rânduri (`write`). */
  const failures = { get: 0, write: 0 };
  /** Cererile de scriere reușite, exact cum le-a trimis writerul (înainte de interpretarea USER_ENTERED). */
  const writes: FakeWrite[] = [];
  /**
   * Cârlige pentru conflicte: `afterWrite` rulează imediat după o scriere reușită (de ex. „altcineva” suprascrie rândul),
   * `overrideGet` poate înlocui rezultatul unei citiri (întoarce `undefined` ca să continue normal).
   */
  const hooks: {
    afterWrite?: ((spreadsheetId: string) => void) | undefined;
    overrideGet?: ((params: GetParams) => unknown[][] | undefined) | undefined;
  } = {};

  function sheetOf(spreadsheetId: string): FakeSheet {
    const sheet = sheets.get(spreadsheetId);
    if (sheet === undefined) throw Object.assign(new Error("Requested entity was not found."), { code: 404 });
    return sheet;
  }

  const gridLimit = (range: string, rows: number): Error =>
    Object.assign(new Error(`Range (${range}) exceeds grid limits. Max rows: ${rows}, max columns: 26`), { code: 400 });

  async function get(params: GetParams): Promise<{ data: { values?: unknown[][] | null | undefined } }> {
    calls.push({
      method: "get",
      spreadsheetId: params.spreadsheetId,
      range: params.range,
      ...(params.valueRenderOption === undefined ? {} : { render: params.valueRenderOption }),
    });
    if (failures.get > 0) {
      failures.get -= 1;
      throw Object.assign(new Error("The service is currently unavailable."), { code: 503 });
    }
    const overridden = hooks.overrideGet?.(params);
    if (overridden !== undefined) return { data: { values: overridden } };

    const sheet = sheetOf(params.spreadsheetId);
    const parsed = parseRange(params.range);
    // Ca în Google: o citire care începe dincolo de grilă dă eroare; una care doar o depășește se taie.
    if (sheet.gridRows !== undefined && parsed.startRow > sheet.gridRows) throw gridLimit(params.range, sheet.gridRows);
    const all: FakeCell[][] = [sheet.headers, ...sheet.rows];
    const lastRow = Math.min(parsed.endRow ?? all.length, all.length);
    const width = Math.min(parsed.toColumn, 255) - parsed.fromColumn + 1;
    const values: unknown[][] = [];
    for (let rowNumber = parsed.startRow; rowNumber <= lastRow; rowNumber += 1) {
      const row = all[rowNumber - 1] ?? [];
      const cells = Array.from({ length: width }, (_, offset) => row[parsed.fromColumn + offset]);
      values.push(
        params.valueRenderOption === "FORMULA"
          ? trimTrailingEmpty(cells.map((cell) => formulaView(cell)))
          : trimTrailingEmpty(cells.map((cell) => display(cell, row))),
      );
    }
    while (values.length > 0 && values[values.length - 1]!.length === 0) values.pop();
    return { data: { values } };
  }

  /** Aplică un set de scrieri: mai întâi se verifică toate (grila), apoi se scrie; ca la Google, o cerere e totul sau nimic. */
  function applyWrites(spreadsheetId: string, data: FakeWrite["data"]): void {
    calls.push({ method: "write", spreadsheetId, range: data.map((entry) => entry.range).join(" | ") });
    if (failures.write > 0) {
      failures.write -= 1;
      throw Object.assign(new Error("The service is currently unavailable."), { code: 503 });
    }
    const sheet = sheetOf(spreadsheetId);
    for (const entry of data) {
      const parsed = parseRange(entry.range);
      const lastRow = parsed.startRow + entry.values.length - 1;
      if (parsed.startRow < 2) throw new Error(`fake: scriere în antet (${entry.range})`);
      if (sheet.gridRows !== undefined && lastRow > sheet.gridRows) throw gridLimit(entry.range, sheet.gridRows);
    }
    for (const entry of data) {
      const parsed = parseRange(entry.range);
      entry.values.forEach((values, offset) => {
        const index = parsed.startRow + offset - 2;
        while (sheet.rows.length <= index) sheet.rows.push([]);
        const row = sheet.rows[index]!;
        values.forEach((value, column) => {
          const target = parsed.fromColumn + column;
          while (row.length < target) row.push("");
          row[target] = userEntered(value);
        });
      });
    }
    writes.push({ spreadsheetId, data: data.map((entry) => ({ range: entry.range, values: entry.values.map((row) => [...row]) })) });
    hooks.afterWrite?.(spreadsheetId);
  }

  const api: FakeSheetsApi = {
    spreadsheets: {
      async get(params) {
        calls.push({ method: "meta", spreadsheetId: params.spreadsheetId, range: params.fields ?? "" });
        const sheet = sheetOf(params.spreadsheetId);
        return {
          data: {
            sheets: [
              {
                properties: {
                  sheetId: sheet.sheetId ?? 0,
                  title: sheet.title ?? "Precomenzi",
                  gridProperties: { rowCount: sheet.gridRows ?? sheet.rows.length + 1 },
                },
              },
            ],
          },
        };
      },
      async batchUpdate(params) {
        calls.push({ method: "grow", spreadsheetId: params.spreadsheetId, range: JSON.stringify(params.requestBody.requests) });
        const sheet = sheetOf(params.spreadsheetId);
        for (const request of params.requestBody.requests) {
          sheet.gridRows = (sheet.gridRows ?? sheet.rows.length + 1) + request.appendDimension.length;
        }
        return {};
      },
      values: {
        get,
        async batchUpdate(params) {
          applyWrites(params.spreadsheetId, params.requestBody.data);
          return {};
        },
        async update(params) {
          applyWrites(params.spreadsheetId, [{ range: params.range, values: params.requestBody.values }]);
          return {};
        },
      },
    },
  };
  // Verificare la compilare: același client servește writerul și importul.
  const compatible: CrmSheetsApi & SheetsValuesReader = api;
  void compatible;

  const eachRow = (spreadsheetId: string) => {
    const sheet = sheetOf(spreadsheetId);
    const keyColumn = sheet.headers.findIndex((header) => header.trim().toLowerCase() === "external key");
    return { sheet, keyColumn };
  };

  return {
    api,
    calls,
    failures,
    hooks,
    writes,
    sheet: (spreadsheetId: string) => sheetOf(spreadsheetId),
    /** Apelurile de scriere de rânduri (`values.batchUpdate` / `values.update`), eventual numai pentru o foaie. */
    writeCalls: (spreadsheetId?: string) =>
      calls.filter((call) => call.method === "write" && (spreadsheetId === undefined || call.spreadsheetId === spreadsheetId)),
    /** Rândurile foii ca text, cu antetul pe primul loc (cum le citește importul). */
    snapshot(spreadsheetId: string): string[][] {
      const sheet = sheetOf(spreadsheetId);
      return [sheet.headers, ...sheet.rows].map((row) => row.map((cell) => display(cell, row)));
    },
    /**
     * Valorile cerute de writer pentru un rând, pe coloane, exact cum au plecat în cerere (înainte de USER_ENTERED);
     * o coloană netrimisă rămâne `undefined`.
     */
    requestedRow(spreadsheetId: string, rowNumber: number): Array<string | number | undefined> {
      const result: Array<string | number | undefined> = [];
      for (const write of writes) {
        if (write.spreadsheetId !== spreadsheetId) continue;
        for (const entry of write.data) {
          const parsed = parseRange(entry.range);
          entry.values.forEach((values, offset) => {
            if (parsed.startRow + offset !== rowNumber) return;
            values.forEach((value, column) => {
              result[parsed.fromColumn + column] = value;
            });
          });
        }
      }
      return result;
    },
    /** Numerele rândurilor (de la 2) care au `External key` = `key`. */
    rowsWithKey(spreadsheetId: string, key: string): number[] {
      const { sheet, keyColumn } = eachRow(spreadsheetId);
      const found: number[] = [];
      sheet.rows.forEach((row, index) => {
        if (display(row[keyColumn], row) === key) found.push(index + 2);
      });
      return found;
    },
    /**
     * Scriptul foii: rândurile cu `External key` și fără ID primesc un ID din serie; rândurile aceleiași chei
     * primesc același ID. Întoarce ID-urile puse, în ordine.
     */
    runIdScript(spreadsheetId: string, prefix: "S" | "D", firstNumber: number): string[] {
      const { sheet, keyColumn } = eachRow(spreadsheetId);
      const assigned = new Map<string, string>();
      for (const row of sheet.rows) {
        const key = display(row[keyColumn], row);
        const id = display(row[1], row);
        if (key === "" || id !== "") continue;
        let value = assigned.get(key);
        if (value === undefined) {
          value = `${prefix}${firstNumber + assigned.size}`;
          assigned.set(key, value);
        }
        row[1] = value;
      }
      return [...assigned.values()];
    },
  };
}
