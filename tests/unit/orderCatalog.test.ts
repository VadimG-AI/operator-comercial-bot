import { describe, expect, test } from "vitest";

import { buildOrderCatalog } from "../../src/orders/orderCatalog.js";

describe("order catalog", () => {
  test("keeps active exact offers per quantity and the approved product name", () => {
    const catalog = buildOrderCatalog({
      products: [
        { sku: "SKU-1", name: "Produs aprobat", status: "active", sourceId: "p1" },
        { sku: "SKU-2", name: "Inactiv", status: "inactive", sourceId: "p2" },
      ],
      offers: [
        { sku: "SKU-1", quantity: 1, price: 269, deliveryIncluded: false, status: "active", sourceId: "o1" },
        { sku: "SKU-1", quantity: 2, price: 420, deliveryIncluded: true, status: "active", sourceId: "o2" },
        { sku: "SKU-1", quantity: 3, price: 560, deliveryIncluded: true, status: "active", sourceId: "o4" },
        { sku: "SKU-2", quantity: 1, price: 199, deliveryIncluded: false, status: "active", sourceId: "o3" },
      ],
      rules: [],
      adRoutes: [],
    });

    expect([...catalog.entries()]).toEqual([
      [
        "SKU-1",
        {
          sku: "SKU-1",
          name: "Produs aprobat",
          offers: new Map([
            [1, 269],
            [2, 420],
            [3, 560],
          ]),
        },
      ],
    ]);
  });

  test("fails closed when a SKU has conflicting active prices for the same quantity", () => {
    expect(() =>
      buildOrderCatalog({
        products: [
          { sku: "SKU-1", name: "Produs", status: "active", sourceId: "p1" },
        ],
        offers: [
          { sku: "SKU-1", quantity: 1, price: 269, deliveryIncluded: false, status: "active", sourceId: "o1" },
          { sku: "SKU-1", quantity: 1, price: 279, deliveryIncluded: false, status: "active", sourceId: "o2" },
        ],
        rules: [],
        adRoutes: [],
      }),
    ).toThrow("conflicting_order_catalog_offer:SKU-1:1");
  });
});

describe("order catalog with ad route offers", () => {
  test("accepts the approved ad offers and set lines as alternative totals", () => {
    const catalog = buildOrderCatalog({
      products: [
        { sku: "10139602", name: "Aparat", status: "active", sourceId: "p1" },
        { sku: "DS5194-1", name: "Gel", status: "active", sourceId: "p2" },
      ],
      offers: [
        { sku: "10139602", quantity: 1, price: 630, deliveryIncluded: false, status: "active", sourceId: "o1" },
        { sku: "DS5194-1", quantity: 1, price: 230, deliveryIncluded: false, status: "active", sourceId: "o2" },
      ],
      rules: [],
      adRoutes: [{
        adId: "ad-vacuum", productName: "Aparat", allowedSkus: ["10139602"], shades: {}, customerTerms: [],
        offers: [{ quantity: 1, price: 590, deliveryIncluded: true }],
        bundles: [{ total: 690, lines: [
          { sku: "10139602", quantity: 1, price: 510 },
          { sku: "DS5194-1", quantity: 1, price: 180 },
        ] }],
        sourceId: "ad-route:ad-vacuum",
      }],
    });
    expect(catalog.get("10139602")?.offers.get(1)).toBe(630);
    expect([...(catalog.get("10139602")?.approvedOfferTotals?.get(1) ?? [])].sort()).toEqual([510, 590]);
    expect([...(catalog.get("DS5194-1")?.approvedOfferTotals?.get(1) ?? [])]).toEqual([180]);
  });
});
