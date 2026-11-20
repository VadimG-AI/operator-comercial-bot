import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
  CRM_SHEET_RANGE,
  CRM_SPREADSHEETS,
  SHEETS_READONLY_SCOPE,
  createCsvSource,
  createGoogleSheetsSource,
  parseCsv,
  type SheetsValuesReader,
} from "../../src/import/crmSheetSource.js";

describe("parseCsv", () => {
  test("reads plain rows, quoted commas and doubled quotes", () => {
    expect(parseCsv('a,b,c\n1,"x, y","say ""hi"""\n')).toEqual([
      ["a", "b", "c"],
      ["1", "x, y", 'say "hi"'],
    ]);
  });

  test("keeps a line break inside a quoted field as one record", () => {
    expect(parseCsv('a,b\n"prima\na doua",2\n3,4')).toEqual([
      ["a", "b"],
      ["prima\na doua", "2"],
      ["3", "4"],
    ]);
  });

  test("accepts CRLF, a BOM and a missing final newline", () => {
    expect(parseCsv("\uFEFFa,b\r\n1,2\r\n3,4")).toEqual([
      ["a", "b"],
      ["1", "2"],
      ["3", "4"],
    ]);
  });

  test("keeps empty fields and turns a blank line into a single empty field", () => {
    expect(parseCsv("a,,c\n\n,,\n")).toEqual([["a", "", "c"], [""], ["", "", ""]]);
  });

  test("an empty text has no records; an unterminated quote is an error", () => {
    expect(parseCsv("")).toEqual([]);
    expect(() => parseCsv('a,"b')).toThrow("csv_unterminated_quote");
  });

  test("keeps a non-breaking space exactly as written", () => {
    expect(parseCsv("SD58031\u00A0,x")[0]?.[0]).toBe("SD58031\u00A0");
  });
});

describe("CSV source", () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "crm-source-"));
    await writeFile(join(directory, "skin.csv"), "Data,ID\n01.01.2026,S1\n", "utf8");
    await writeFile(join(directory, "online.csv"), "Data,ID\n02.01.2026,D1\n", "utf8");
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test("a directory serves both CRMs from skin.csv and online.csv", async () => {
    const source = await createCsvSource(directory);
    expect(source.kind).toBe("csv");
    expect(source.coversAllCrms).toBe(true);
    expect(await source.read("skin")).toEqual([["Data", "ID"], ["01.01.2026", "S1"]]);
    expect(await source.read("online")).toEqual([["Data", "ID"], ["02.01.2026", "D1"]]);
  });

  test("a single file serves one sheet and cannot cover all CRMs", async () => {
    const source = await createCsvSource(join(directory, "skin.csv"));
    expect(source.coversAllCrms).toBe(false);
    expect(await source.read("skin")).toEqual([["Data", "ID"], ["01.01.2026", "S1"]]);
  });

  test("a missing path is an error", async () => {
    await expect(createCsvSource(join(directory, "nu-exista.csv"))).rejects.toThrow();
  });

  test("the committed fixtures have the expected layouts (Skin 21 columns with gaps, Online 19)", async () => {
    const source = await createCsvSource("fixtures/crm");
    const skin = await source.read("skin");
    const online = await source.read("online");
    expect(skin[0]).toHaveLength(21);
    expect(skin[0]?.[5]).toBe("");
    expect(skin[0]?.[7]).toBe("");
    expect(skin[0]?.[8]).toBe("");
    expect(online[0]).toHaveLength(19);
    expect(online[0]?.slice(5, 9)).toEqual(["Adresa", "Denumire", "Articol", "Culoare"]);
  });
});

describe("Google Sheets source (fake client, no network)", () => {
  function fakeSheets(values: unknown[][] | null | undefined) {
    const calls: Array<{ spreadsheetId: string; range: string; valueRenderOption: string }> = [];
    const reader: SheetsValuesReader = {
      spreadsheets: {
        values: {
          get: async (params) => {
            calls.push(params);
            return { data: { values } };
          },
        },
      },
    };
    return { reader, calls };
  }

  test("reads Precomenzi!A:U of the right spreadsheet as FORMATTED_VALUE and turns every cell into text", async () => {
    const { reader, calls } = fakeSheets([["Data", "ID"], ["15.11.2026", 5, null, undefined, true]]);
    const source = await createGoogleSheetsSource({ sheets: reader });
    expect(source.kind).toBe("sheets");
    expect(source.coversAllCrms).toBe(true);

    expect(await source.read("skin")).toEqual([
      ["Data", "ID"],
      ["15.11.2026", "5", "", "", "true"],
    ]);
    await source.read("online");
    expect(calls).toEqual([
      { spreadsheetId: CRM_SPREADSHEETS.skin.spreadsheetId, range: "Precomenzi!A:U", valueRenderOption: "FORMATTED_VALUE" },
      { spreadsheetId: CRM_SPREADSHEETS.online.spreadsheetId, range: "Precomenzi!A:U", valueRenderOption: "FORMATTED_VALUE" },
    ]);
  });

  test("an empty answer from the API is an empty sheet", async () => {
    const { reader } = fakeSheets(undefined);
    const source = await createGoogleSheetsSource({ sheets: reader });
    expect(await source.read("skin")).toEqual([]);
  });

  test("the two spreadsheets are the ones named in the plan", () => {
    expect(CRM_SPREADSHEETS.skin.spreadsheetId).toBe("1YSd-DbGnzMH2Fg90zEEs3iFY8fAJmG1OsgXe4D3DdyY");
    expect(CRM_SPREADSHEETS.online.spreadsheetId).toBe("1Df6LNl5EuB1-ispL9cUWEkK22tgyo4nf_a7MayTA78Q");
    expect(CRM_SHEET_RANGE).toBe("Precomenzi!A:U");
  });

  test("the import asks Google for the read-only scope only", () => {
    expect(SHEETS_READONLY_SCOPE).toBe("https://www.googleapis.com/auth/spreadsheets.readonly");
  });

  test("without a client and without credentials there is nothing to read from", async () => {
    await expect(createGoogleSheetsSource({})).rejects.toThrow("GOOGLE_SERVICE_ACCOUNT_FILE");
  });
});
