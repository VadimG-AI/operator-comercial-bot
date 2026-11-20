import { expect, test } from "vitest";

import { GoogleSheetsApiClient } from "../../src/orders/googleSheetsClient.js";

test("Google Sheets suma_column_uses_exact_bundle_offer_total", async () => {
  const headers = [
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
    "pagina",
    "suma",
    "external_key",
    "operator",
  ];
  let appendedValues: Array<Array<string | number>> | undefined;
  const api = Object.create(GoogleSheetsApiClient.prototype) as GoogleSheetsApiClient;
  Object.defineProperties(api, {
    spreadsheetId: { value: "spreadsheet-id" },
    sheetName: { value: "Precomenzi" },
    sheets: {
      value: {
      spreadsheets: {
        values: {
          get: async () => ({ data: { values: [headers] } }),
          append: async (request: {
            requestBody?: { values?: Array<Array<string | number>> };
          }) => {
            appendedValues = request.requestBody?.values;
            return { data: { updates: { updatedRange: "Precomenzi!A2:L2" } } };
          },
        },
      },
      },
    },
  });

  await api.appendOrder({
    externalKey: "bundle-560",
    source: "F",
    customerName: "Client Test",
    phone: "060000000",
    address: "Adresă de test",
    page: "Skin Look",
    createdAt: new Date("2026-10-18T12:00:00.000Z"),
    operator: "AI",
    totalAmount: 560,
    items: [
      {
        sku: "SKU-1",
        productName: "Produs 1",
        quantity: 3,
        unitPrice: 186.67,
        offerTotal: 560,
      },
    ],
  });

  const written = Object.fromEntries(
    headers.map((header, index) => [header, appendedValues?.[0]?.[index]]),
  );
  expect(written.suma).toBe(560);
  expect(written.statut).toBe("19. Inregistrat");
  expect(written.pagina).toBe("Skin");
});
