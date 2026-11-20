import { describe, expect, test } from "vitest";

import type { Catalog, OrderDraft } from "../../src/orders/types.js";
import { validateOrderDraft } from "../../src/orders/validateOrder.js";

const catalog: Catalog = new Map([
  [
    "SKU-1",
    {
      sku: "SKU-1",
      name: "Produs demonstrativ",
      offers: new Map([
        [1, 249],
        [2, 498],
        [3, 560],
      ]),
    },
  ],
  [
    "SKU-2",
    { sku: "SKU-2", name: "Al doilea produs", offers: new Map([[1, 199]]) },
  ],
]);

function validDraft(overrides: Partial<OrderDraft> = {}): OrderDraft {
  return {
    externalKey: "conversation-1:order-1",
    source: "instagram",
    customerName: "Client Test",
    phone: "060000000",
    address: "Adresă de test",
    page: "Skin Look",
    createdAt: new Date("2026-10-18T12:00:00.000Z"),
    items: [
      {
        sku: "SKU-1",
        productName: "Produs demonstrativ",
        quantity: 1,
        unitPrice: 249,
      },
    ],
    ...overrides,
  };
}

describe("validateOrderDraft", () => {
  test.each([
    ["customerName", { customerName: "" }, "missing_customer_name"],
    ["phone", { phone: "" }, "missing_phone"],
    ["address", { address: "" }, "missing_address"],
    ["product", { items: [] }, "missing_product"],
    [
      "quantity",
      { items: [{ sku: "SKU-1", unitPrice: 249 }] },
      "missing_quantity",
    ],
    [
      "price",
      { items: [{ sku: "SKU-1", quantity: 1 }] },
      "missing_price",
    ],
  ] as const)("rejects_missing_%s", (_field, overrides, expectedCode) => {
    const result = validateOrderDraft(validDraft(overrides), catalog);

    expect(Array.isArray(result)).toBe(true);
    expect(result).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: expectedCode })]),
    );
  });

  test("unknown_sku_needs_operator", () => {
    const result = validateOrderDraft(
      validDraft({
        items: [{ sku: "UNKNOWN", quantity: 1, unitPrice: 249 }],
      }),
      catalog,
    );

    expect(result).toEqual([
      expect.objectContaining({ code: "unknown_sku", itemIndex: 0 }),
    ]);
  });

  test("catalog_price_mismatch_needs_operator", () => {
    const result = validateOrderDraft(
      validDraft({
        items: [{ sku: "SKU-1", quantity: 1, unitPrice: 250 }],
      }),
      catalog,
    );

    expect(result).toEqual([
      expect.objectContaining({ code: "price_mismatch", itemIndex: 0 }),
    ]);
  });

  test("valid_multi_product_order_keeps_one_external_key_and_operator_ai", () => {
    const result = validateOrderDraft(
      validDraft({
        items: [
          { sku: "SKU-1", quantity: 2, unitPrice: 249 },
          { sku: "SKU-2", quantity: 1, unitPrice: 199 },
        ],
      }),
      catalog,
    );

    expect(Array.isArray(result)).toBe(false);
    expect(result).toMatchObject({
      externalKey: "conversation-1:order-1",
      operator: "AI",
      totalAmount: 697,
      items: [
        { sku: "SKU-1", quantity: 2, unitPrice: 249, offerTotal: 498 },
        { sku: "SKU-2", quantity: 1, unitPrice: 199, offerTotal: 199 },
      ],
    });
  });

  test("three_unit_bundle_keeps_exact_offer_total_560", () => {
    const result = validateOrderDraft(
      validDraft({
        items: [
          {
            sku: "SKU-1",
            quantity: 3,
            unitPrice: 186.67,
            offerTotal: 560,
          },
        ],
      }),
      catalog,
    );

    expect(result).toMatchObject({
      totalAmount: 560,
      items: [{ sku: "SKU-1", quantity: 3, unitPrice: 186.67, offerTotal: 560 }],
    });
  });

  test("quantity_without_exact_active_offer_needs_operator", () => {
    const result = validateOrderDraft(
      validDraft({
        items: [{ sku: "SKU-1", quantity: 4, unitPrice: 249 }],
      }),
      catalog,
    );

    expect(result).toEqual([
      expect.objectContaining({ code: "unknown_offer", itemIndex: 0 }),
    ]);
  });
});

describe("validateOrderDraft with approved ad offers", () => {
  const adCatalog: Catalog = new Map([
    ["10139602", { sku: "10139602", name: "Aparat", offers: new Map([[1, 630]]), approvedOfferTotals: new Map([[1, new Set([590, 510])]]) }],
    ["DS5194-1", { sku: "DS5194-1", name: "Gel", offers: new Map([[1, 230]]), approvedOfferTotals: new Map([[1, new Set([180])]]) }],
  ]);

  test("accepts the set lines 510 + 180 approved on the ad", () => {
    const result = validateOrderDraft(validDraft({
      items: [
        { sku: "10139602", quantity: 1, unitPrice: 510, offerTotal: 510 },
        { sku: "DS5194-1", quantity: 1, unitPrice: 180, offerTotal: 180 },
      ],
    }), adCatalog);
    expect(result).toMatchObject({ totalAmount: 690, items: [{ offerTotal: 510 }, { offerTotal: 180 }] });
  });

  test("still rejects a total that is neither in Price nor approved on an ad", () => {
    const result = validateOrderDraft(validDraft({
      items: [{ sku: "10139602", quantity: 1, unitPrice: 500, offerTotal: 500 }],
    }), adCatalog);
    expect(result).toContainEqual(expect.objectContaining({ code: "offer_mismatch" }));
  });
});
