import { describe, expect, test } from "vitest";

import { GoogleSheetsApiClient } from "../../src/orders/googleSheetsClient.js";

describe("Google Sheets timeout (audit H-1, 2026-11-10)", () => {
  test("the_sheets_client_has_a_finite_request_timeout", () => {
    const client = new GoogleSheetsApiClient("sheet-id", "Precomenzi", "missing-credentials.json");
    const sheets = (client as unknown as { sheets: { context: { _options: { timeout?: number } } } }).sheets;
    expect(sheets.context._options.timeout).toBe(20_000);
  });
});
