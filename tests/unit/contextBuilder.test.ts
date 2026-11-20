import { describe, expect, test } from "vitest";

import { buildSellerContext } from "../../src/ai/contextBuilder.js";
import { deriveConversationState } from "../../src/ai/conversationState.js";

const facts = deriveConversationState({
  messages: [{ role: "customer", text: "Cât costă crema?" }],
  knownOrder: { productSku: "ME1010" },
});

describe("buildSellerContext", () => {
  test("entry ad offer has priority over approved catalog price", () => {
    const context = buildSellerContext({
      facts,
      entryOffers: [
        { sourceId: "ad-1", sku: "ME1010", quantity: 1, price: 249 },
      ],
      catalogOffers: [
        { sourceId: "catalog:ME1010:1", sku: "ME1010", quantity: 1, price: 269 },
      ],
      rules: [{ sourceId: "policy-1", text: "Nu inventa prețuri." }],
      priorOrders: [],
    });

    expect(context.sourcePriority).toEqual([
      "entry_offer",
      "approved_catalog",
      "conversation_memory",
      "skin_look_rules",
      "prior_orders",
    ]);
    expect(context.selectedOffer).toMatchObject({ sourceId: "ad-1", price: 249 });
    expect(context.handoffReason).toBeUndefined();
  });

  test("two conflicting prices at the same priority produce handoff", () => {
    const context = buildSellerContext({
      facts,
      entryOffers: [
        { sourceId: "ad-1-a", sku: "ME1010", quantity: 1, price: 249 },
        { sourceId: "ad-1-b", sku: "ME1010", quantity: 1, price: 269 },
      ],
      catalogOffers: [],
      rules: [],
      priorOrders: [],
    });

    expect(context.selectedOffer).toBeUndefined();
    expect(context.handoffReason).toBe("contradictory_offer");
  });

  test("keeps identical offers for unresolved variants available without choosing a SKU", () => {
    const knownOrder = { productName: "Stick Kakashow", quantity: 1 };
    const familyFacts = deriveConversationState({
      messages: [{ role: "customer", text: "Cât costă?" }],
      knownOrder,
    });
    const familyOffers = [
      { sourceId: "ad-route:stick", sku: "C435-1", quantity: 1, price: 269 },
      { sourceId: "ad-route:stick", sku: "C435-2", quantity: 1, price: 269 },
    ];
    const context = buildSellerContext({
      facts: familyFacts,
      entryOffers: [],
      catalogOffers: familyOffers,
      rules: [],
      priorOrders: [],
      allowedSkus: ["C435-1", "C435-2"],
    });

    expect(context.selectedOffer).toBeUndefined();
    expect(context.availableOffers).toEqual(familyOffers);
    expect(context.allowedSkus).toEqual(["C435-1", "C435-2"]);
    expect(context.sourceIds).toContain("ad-route:stick");
  });
});
