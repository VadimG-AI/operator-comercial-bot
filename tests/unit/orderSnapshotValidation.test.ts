import { describe, expect, test } from "vitest";

import { catalogWithConversationSnapshots } from "../../src/orders/orderService.js";
import type { Catalog } from "../../src/orders/types.js";
import { validateOrderDraft } from "../../src/orders/validateOrder.js";

const catalog: Catalog = new Map([["SD51209", { sku: "SD51209", name: "Produs", offers: new Map([[1, 218]]) }]]);

function fakePool(rows: Array<{ product_name: string; offers: unknown }>) {
  return { query: async () => ({ rows }) } as never;
}

function draft(offerTotal: number) {
  return {
    externalKey: "meta:dorina",
    source: "meta",
    customerName: "Client Test",
    phone: "+37369000000",
    address: "Adresă test",
    createdAt: new Date("2026-11-12T10:00:00Z"),
    items: [{ sku: "SD51209", productName: "Produs", quantity: 1, unitPrice: offerTotal, offerTotal }],
  };
}

describe("order validation against the conversation snapshot (audit G-5, 2026-11-10)", () => {
  const snapshot = [{
    product_name: "Produs din oferta istorică",
    offers: [{ sku: "SD51209", quantity: 1, productPrice: 260, deliveryPrice: 0, totalPrice: 260, deliveryIncluded: true }],
  }];

  test("the historical 260 accepted by the customer passes although the catalog now says 218", async () => {
    const effective = await catalogWithConversationSnapshots(fakePool(snapshot), catalog, "conversation-1");
    expect(Array.isArray(validateOrderDraft(draft(260) as never, effective))).toBe(false);
  });

  test("the current catalog price still passes", async () => {
    const effective = await catalogWithConversationSnapshots(fakePool(snapshot), catalog, "conversation-1");
    expect(Array.isArray(validateOrderDraft(draft(218) as never, effective))).toBe(false);
  });

  test("a total that is neither in the snapshot nor in the catalog is still rejected", async () => {
    const effective = await catalogWithConversationSnapshots(fakePool(snapshot), catalog, "conversation-1");
    const result = validateOrderDraft(draft(300) as never, effective);
    expect(Array.isArray(result)).toBe(true);
  });

  test("without a conversation the catalog is used unchanged", async () => {
    expect(await catalogWithConversationSnapshots(fakePool(snapshot), catalog, null)).toBe(catalog);
  });
});
