import { describe, expect, test } from "vitest";

import type { SellerContext } from "../../src/ai/contextBuilder.js";
import { deriveConversationState } from "../../src/ai/conversationState.js";
import type { ModelDecision } from "../../src/ai/types.js";
import { validateSellerDecision } from "../../src/ai/validateDecision.js";

function context(overrides: Partial<SellerContext> = {}): SellerContext {
  return {
    facts: deriveConversationState({
      messages: [{ role: "customer", text: "Salut" }],
      knownOrder: { productSku: "ME1010", quantity: 1 },
    }),
    sourcePriority: [
      "entry_offer",
      "approved_catalog",
      "conversation_memory",
      "skin_look_rules",
      "prior_orders",
    ],
    rules: [],
    priorOrders: [],
    sourceIds: ["shadow-universal-rules-v1"],
    allowedSkus: ["ME1010"],
    ...overrides,
  };
}

function offer(
  overrides: Partial<NonNullable<SellerContext["selectedOffer"]>> = {},
): NonNullable<SellerContext["selectedOffer"]> {
  return {
    sourceId: "ad-1",
    sku: "ME1010",
    quantity: 1,
    price: 249,
    ...overrides,
  };
}

function replyDecision(): ModelDecision {
  return {
    action: "reply",
    language: "RO",
    replyText: "Bună ziua!",
    factsUsed: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  };
}

function issueCodes(result: ReturnType<typeof validateSellerDecision>): string[] {
  return Array.isArray(result) ? result.map((issue) => issue.code) : [];
}

describe("verified commercial context", () => {
  test("accepts a selected offer with a listed source, allowed SKU, positive quantity, and nonnegative finite price", () => {
    const result = validateSellerDecision(
      replyDecision(),
      context({
        selectedOffer: offer({ price: 0 }),
        sourceIds: ["ad-1"],
      }),
    );

    expect(Array.isArray(result)).toBe(false);
  });

  test("accepts a valid offer from available offers", () => {
    const result = validateSellerDecision(
      replyDecision(),
      context({
        availableOffers: [offer()],
        sourceIds: ["ad-1"],
      }),
    );

    expect(Array.isArray(result)).toBe(false);
  });

  const rejectedOffers: Array<
    [string, Partial<NonNullable<SellerContext["selectedOffer"]>>, Partial<SellerContext>]
  > = [
    ["an empty source ID", { sourceId: "" }, { sourceIds: ["ad-1"] }],
    ["a source ID absent from sourceIds", {}, { sourceIds: ["shadow-universal-rules-v1"] }],
    ["a SKU absent from allowedSkus", {}, { sourceIds: ["ad-1"], allowedSkus: ["OTHER"] }],
    ["a zero quantity", { quantity: 0 }, { sourceIds: ["ad-1"] }],
    ["a fractional quantity", { quantity: 1.5 }, { sourceIds: ["ad-1"] }],
    ["a non-finite price", { price: Number.NaN }, { sourceIds: ["ad-1"] }],
    ["a negative price", { price: -1 }, { sourceIds: ["ad-1"] }],
  ];

  for (const [description, offerOverrides, contextOverrides] of rejectedOffers) {
    test(`rejects commercial grounding with ${description}`, () => {
      const result = validateSellerDecision(
        replyDecision(),
        context({
          selectedOffer: offer(offerOverrides),
          ...contextOverrides,
        }),
      );

      expect(issueCodes(result)).toContain("unverified_commercial_context");
    });
  }

  test("rejects universal rules and an allowed SKU when no offer exists", () => {
    const result = validateSellerDecision(
      replyDecision(),
      context({
        sourceIds: ["shadow-universal-rules-v1"],
        allowedSkus: ["ME1010"],
      }),
    );

    expect(issueCodes(result)).toContain("unverified_commercial_context");
  });
});
