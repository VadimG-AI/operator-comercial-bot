import { describe, expect, test } from "vitest";

import { getCatalogProduct, searchCatalog } from "../../src/ai/catalogTools.js";
import type { CatalogLine } from "../../src/ai/sellerV3.js";

const catalog: CatalogLine[] = [
  {
    sku: "SD80939",
    title: "Crema dragon",
    description: "Cremă hidratantă antirid pentru față. Ajută la hidratare și fermitate.",
    descriptionSourceId: "Price!B7:C7",
    sourceId: "Price!B7:F7",
    offers: [
      { quantity: 1, price: 289, deliveryIncluded: false },
      { quantity: 2, price: 470, deliveryIncluded: true },
    ],
  },
  {
    sku: "OTHER",
    title: "Cremă hidratantă cu avocado",
    description: "Cremă pentru față.",
    sourceId: "Price!B8:F8",
    offers: [{ quantity: 1, price: 250, deliveryIncluded: false }],
  },
];

describe("catalog tools", () => {
  test("finds the canonical product name instead of a generic description match", () => {
    expect(searchCatalog(catalog, "Ce conține crema dragon și cât costă?")[0]).toMatchObject({
      sku: "SD80939",
      title: "Crema dragon",
      sourceId: "Price!B7:C7",
    });
  });

  test("returns the complete selected product with exact offers", () => {
    expect(getCatalogProduct(catalog, "sd80939")).toMatchObject({
      title: "Crema dragon",
      offers: [
        { quantity: 1, price: 289, deliveryIncluded: false },
        { quantity: 2, price: 470, deliveryIncluded: true },
      ],
    });
  });
});
