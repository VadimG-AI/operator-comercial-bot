import { describe, expect, test } from "vitest";

import { buildSellerContext } from "../../src/ai/contextBuilder.js";
import { deriveConversationState } from "../../src/ai/conversationState.js";
import { buildOpenAiSellerInput } from "../../src/ai/openAiClient.js";

describe("buildOpenAiSellerInput", () => {
  test("passes both available variant offers while leaving the SKU unresolved", () => {
    const knownOrder = { productName: "Stick Kakashow", quantity: 1 };
    const context = buildSellerContext({
      facts: deriveConversationState({
        messages: [{ role: "customer", text: "Cât costă?" }],
        knownOrder,
      }),
      entryOffers: [],
      catalogOffers: [
        {
          sourceId: "ad-route:stick",
          sku: "C435-1",
          quantity: 1,
          price: 269,
        },
        {
          sourceId: "ad-route:stick",
          sku: "C435-2",
          quantity: 1,
          price: 269,
        },
      ],
      rules: [],
      priorOrders: [],
      allowedSkus: ["C435-1", "C435-2"],
      variantLabels: { "C435-1": "Ivory", "C435-2": "Natural" },
    });

    const input = buildOpenAiSellerInput(context);

    expect(input.selectedOffer).toBeUndefined();
    expect(input.knownOrder).toEqual({
      productName: "Stick Kakashow",
      quantity: 1,
    });
    expect(input.missingOrderFields).toContain("productSku");
    expect(input.allowedSkus).toEqual(["C435-1", "C435-2"]);
    expect(input.allowedVariants).toEqual([
      { sku: "C435-1", label: "Ivory" },
      { sku: "C435-2", label: "Natural" },
    ]);
    expect(input.availableOffers).toEqual([
      expect.objectContaining({ sku: "C435-1", quantity: 1, price: 269 }),
      expect.objectContaining({ sku: "C435-2", quantity: 1, price: 269 }),
    ]);
  });
});
