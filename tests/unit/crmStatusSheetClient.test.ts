import { describe, expect, test } from "vitest";

import type { CrmSheetsApi } from "../../src/crm/crmSheetWriter.js";
import { createStatusSheetClient, createStatusSheetClientFromConfig } from "../../src/crm/crmStatusSheetSync.js";
import { ONLINE_HEADERS_TODAY, SKIN_HEADERS } from "../helpers/fakeCrmSheets.js";

const SKIN_ID = "skin-sheet";
const ONLINE_ID = "online-sheet";

type Request =
  | { kind: "get"; spreadsheetId: string; range: string; render: string | undefined }
  | { kind: "write"; spreadsheetId: string; input: string; data: Array<{ range: string; values: Array<Array<string | number>> }> };

/** Un client Google de mână: întoarce valorile date pe interval și păstrează exact cererile primite. */
function stubApi(values: Record<string, unknown[][]> = {}) {
  const requests: Request[] = [];
  const api: CrmSheetsApi = {
    spreadsheets: {
      get: async () => ({ data: {} }),
      batchUpdate: async () => ({}),
      values: {
        get: async (params) => {
          requests.push({ kind: "get", spreadsheetId: params.spreadsheetId, range: params.range, render: params.valueRenderOption });
          return { data: { values: values[params.range] ?? [] } };
        },
        batchUpdate: async (params) => {
          requests.push({
            kind: "write",
            spreadsheetId: params.spreadsheetId,
            input: params.requestBody.valueInputOption,
            data: params.requestBody.data.map((entry) => ({ range: entry.range, values: entry.values.map((row) => [...row]) })),
          });
          return {};
        },
      },
    },
  };
  return { api, requests };
}

const ranges = (requests: Request[]): string[] => requests.map((request) => (request.kind === "get" ? request.range : request.data.map((entry) => entry.range).join(" | ")));

describe("citirea foii (antet și coloanele B..T)", () => {
  test("antetul `'Precomenzi'!1:1`, apoi coloanele B..T de la rândul 2; rândurile se numerotează de la 2, celulele lipsă sunt goale", async () => {
    const { api, requests } = stubApi({
      "'Precomenzi'!1:1": [SKIN_HEADERS],
      // B..T: ID (B), …, Statut (L, poziția 10), …, External key (T, poziția 18); rândurile scurte lipsesc la capăt.
      "'Precomenzi'!B2:T": [
        ["S9101", "F", "Nume", "", "", "", "", "", "", "", "1. Precomanda", "", "", "", "", "", "", "", "crm_form:abc"],
        [],
        ["S9103", "F", "", "", "", "", "", "", "", "", " 3. Livrat "],
      ],
    });
    const client = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: api });

    const snapshot = await client.readSnapshot("Skin Look");

    expect(ranges(requests)).toEqual(["'Precomenzi'!1:1", "'Precomenzi'!B2:T"]);
    expect(requests.every((request) => request.kind === "get" && request.spreadsheetId === SKIN_ID && request.render === undefined)).toBe(true);
    expect(snapshot.layout).toEqual({ keyIndex: 19 });
    expect(snapshot.rows).toEqual([
      { row: 2, id: "S9101", status: "1. Precomanda", key: "crm_form:abc" },
      { row: 3, id: "", status: "", key: "" },
      { row: 4, id: "S9103", status: "3. Livrat", key: "" },
    ]);
  });

  test("o foaie fără coloana `External key` se citește doar până la `Statut` (L), fără chei", async () => {
    const { api, requests } = stubApi({
      "'Precomenzi'!1:1": [ONLINE_HEADERS_TODAY],
      "'Precomenzi'!B2:L": [["D9101", "F", "", "", "", "", "", "", "", "", "4. Anulat"]],
    });
    const client = createStatusSheetClient({ spreadsheetIds: { Online: ONLINE_ID }, sheets: api });

    const snapshot = await client.readSnapshot("Online");

    expect(ranges(requests)).toEqual(["'Precomenzi'!1:1", "'Precomenzi'!B2:L"]);
    expect(snapshot.layout).toEqual({ keyIndex: null });
    expect(snapshot.rows).toEqual([{ row: 2, id: "D9101", status: "4. Anulat", key: "" }]);
  });

  test("antet care nu e cel așteptat: eroare cu cod fix, fără nicio citire de date", async () => {
    const wrong = SKIN_HEADERS.map((header, index) => (index === 1 ? "Cod" : header));
    const { api, requests } = stubApi({ "'Precomenzi'!1:1": [wrong] });
    const client = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: api });

    await expect(client.readSnapshot("Skin Look")).rejects.toThrow("sheet_header_mismatch");
    expect(ranges(requests)).toEqual(["'Precomenzi'!1:1"]);
  });

  test("recitirea de verificare: intervalul B..T al rândurilor cerute; rândurile lipsă vin goale", async () => {
    const { api, requests } = stubApi({
      "'Precomenzi'!B5:T7": [["S9101", "F", "", "", "", "", "", "", "", "", "1. Precomanda", "", "", "", "", "", "", "", "k"]],
    });
    const client = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: api });

    const rows = await client.readRows("Skin Look", { keyIndex: 19 }, 5, 7);

    expect(ranges(requests)).toEqual(["'Precomenzi'!B5:T7"]);
    expect(rows).toEqual([
      { row: 5, id: "S9101", status: "1. Precomanda", key: "k" },
      { row: 6, id: "", status: "", key: "" },
      { row: 7, id: "", status: "", key: "" },
    ]);
    const online = await client.readRows("Skin Look", { keyIndex: null }, 9, 9);
    expect(ranges(requests).at(-1)).toBe("'Precomenzi'!B9:L9");
    expect(online).toEqual([{ row: 9, id: "", status: "", key: "" }]);
  });

  test("celulele L cu formulă se găsesc citind cu `FORMULA`; textul care arată a formulă fără „=” sau cu spații înainte contează corect", async () => {
    const { api, requests } = stubApi({
      "'Precomenzi'!L5:L8": [["1. Precomanda"], ["=IF(A6=\"\";\"\";\"x\")"], ["  =B7"], ["'=text"]],
    });
    const client = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: api });

    const formulas = await client.readFormulaRows("Skin Look", 5, 8);

    expect(requests).toEqual([{ kind: "get", spreadsheetId: SKIN_ID, range: "'Precomenzi'!L5:L8", render: "FORMULA" }]);
    expect([...formulas].sort()).toEqual([6, 7]);
  });
});

describe("scrierea în coloana L", () => {
  test("un singur `values.batchUpdate`, USER_ENTERED, numai celulele L cerute", async () => {
    const { api, requests } = stubApi();
    const client = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: api });

    await client.writeStatuses("Online", [5, 9, 10], "3. Livrat");

    expect(requests).toEqual([
      {
        kind: "write",
        spreadsheetId: ONLINE_ID,
        input: "USER_ENTERED",
        data: [
          { range: "'Precomenzi'!L5", values: [["3. Livrat"]] },
          { range: "'Precomenzi'!L9", values: [["3. Livrat"]] },
          { range: "'Precomenzi'!L10", values: [["3. Livrat"]] },
        ],
      },
    ]);
  });

  test("fără rânduri nu se trimite nicio cerere", async () => {
    const { api, requests } = stubApi();
    const client = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: api });
    await client.writeStatuses("Skin Look", [], "4. Anulat");
    expect(requests).toEqual([]);
  });

  test("numele filei cu apostrof se citează ca în A1 (`'` dublat)", async () => {
    const { api, requests } = stubApi({ "'O''Foaie'!1:1": [SKIN_HEADERS], "'O''Foaie'!B2:T": [] });
    const client = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID }, sheets: api, sheetName: "O'Foaie" });
    await client.readSnapshot("Skin Look");
    await client.writeStatuses("Skin Look", [3], "4. Anulat");
    expect(ranges(requests)).toEqual(["'O''Foaie'!1:1", "'O''Foaie'!B2:T", "'O''Foaie'!L3"]);
  });
});

describe("ce înseamnă „configurat”", () => {
  test("o pagină e configurată numai cu ID de foaie nevid și client Google", async () => {
    const { api, requests } = stubApi();
    const full = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: "" }, sheets: api });
    expect(full.isConfigured("Skin Look")).toBe(true);
    expect(full.isConfigured("Online")).toBe(false);
    const noClient = createStatusSheetClient({ spreadsheetIds: { "Skin Look": SKIN_ID, Online: ONLINE_ID }, sheets: undefined });
    expect(noClient.isConfigured("Skin Look")).toBe(false);
    expect(noClient.isConfigured("Online")).toBe(false);
    // O pagină neconfigurată nu atinge foaia, nici măcar pentru o citire.
    await expect(full.readSnapshot("Online")).rejects.toThrow("sheet_not_configured:Online");
    await expect(noClient.writeStatuses("Skin Look", [2], "4. Anulat")).rejects.toThrow("sheet_not_configured:Skin Look");
    expect(requests).toEqual([]);
  });

  test("clientul din configurație: fără ID-uri sau fără cont de serviciu nicio pagină nu e configurată (niciodată foile reale implicite)", () => {
    for (const config of [{}, { crmSkinSheetId: "abc" }, { crmOnlineSheetId: "abc" }, { googleServiceAccountFile: "nu-exista.json" }]) {
      const client = createStatusSheetClientFromConfig(config);
      expect(client.isConfigured("Skin Look"), JSON.stringify(config)).toBe(false);
      expect(client.isConfigured("Online"), JSON.stringify(config)).toBe(false);
    }
  });
});
