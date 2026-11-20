import { describe, expect, test } from "vitest";

import type { SellerContext } from "../../src/ai/contextBuilder.js";
import { deriveConversationState } from "../../src/ai/conversationState.js";
import type { ModelDecision } from "../../src/ai/types.js";
import { validateSellerDecision } from "../../src/ai/validateDecision.js";

function context(): SellerContext {
  return {
    facts: deriveConversationState({
      messages: [{ role: "customer", text: "Cât costă și cum comand?" }],
      knownOrder: { productSku: "ME1010", quantity: 1 },
    }),
    sourcePriority: [
      "entry_offer",
      "approved_catalog",
      "conversation_memory",
      "skin_look_rules",
      "prior_orders",
    ],
    selectedOffer: {
      sourceId: "ad-1",
      sku: "ME1010",
      quantity: 1,
      price: 249,
    },
    rules: [{ sourceId: "policy-1", text: "Nu oferi reduceri neaprobate." }],
    priorOrders: [],
    sourceIds: ["ad-1", "policy-1"],
    allowedSkus: ["ME1010", "111157"],
    variantLabels: {},
  };
}

function decision(overrides: Partial<ModelDecision> = {}): ModelDecision {
  return {
    action: "collect_order_field",
    language: "RO",
    replyText: "Prețul este 249 lei. Cum vă numiți?",
    factsUsed: [
      { sourceId: "ad-1", kind: "price", value: 249 },
      { sourceId: "ad-1", kind: "sku", value: "ME1010" },
    ],
    missingOrderField: "customerName",
    tokenUsage: { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
    ...overrides,
  };
}

function issueCodes(result: ReturnType<typeof validateSellerDecision>): string[] {
  return Array.isArray(result) ? result.map((issue) => issue.code) : [];
}

describe("validateSellerDecision", () => {
  test("rejects personal-data collection while the product remains unknown", () => {
    const unknownProductContext = context();
    unknownProductContext.facts = deriveConversationState({
      messages: [{ role: "customer", text: "Salut" }],
      knownOrder: {},
    });
    const result = validateSellerDecision(
      decision({ replyText: "Care sunt numele și prenumele?", factsUsed: [] }),
      unknownProductContext,
    );
    expect(issueCodes(result)).toContain("wrong_missing_order_field");
  });

  test("rejects a model decision when universal rules and an allowed SKU lack an offer", () => {
    const ungroundedContext = context();
    delete ungroundedContext.selectedOffer;
    ungroundedContext.sourceIds = ["shadow-universal-rules-v1"];
    ungroundedContext.allowedSkus = ["ME1010"];

    const result = validateSellerDecision(
      decision({
        action: "reply",
        replyText: "Bună ziua!",
        factsUsed: [],
      }),
      ungroundedContext,
    );

    expect(issueCodes(result)).toContain("unverified_commercial_context");
  });

  test("rejects a grounded price reply that omits the currency", () => {
    const result = validateSellerDecision(
      decision({
        replyText: "Prețul este 249. Care sunt numele și prenumele?",
      }),
      context(),
    );
    expect(issueCodes(result)).toContain("missing_price_currency");
  });

  test("rejects a customer-name question that does not explicitly request surname", () => {
    const result = validateSellerDecision(
      decision({ replyText: "Prețul este 249 lei. Cum vă numiți?" }),
      context(),
    );
    expect(issueCodes(result)).toContain("missing_full_name_request");
  });

  test("rejects invented price", () => {
    const result = validateSellerDecision(
      decision({
        replyText: "Prețul este 299 lei. Cum vă numiți?",
        factsUsed: [{ sourceId: "ad-1", kind: "price", value: 299 }],
      }),
      context(),
    );
    expect(issueCodes(result)).toContain("unsupported_price");
  });

  test("rejects unknown upsell SKU", () => {
    const result = validateSellerDecision(
      decision({ action: "offer_upsell", upsellSku: "UNKNOWN" }),
      context(),
    );
    expect(issueCodes(result)).toContain("unknown_sku");
  });

  test("rejects two questions in one reply", () => {
    const result = validateSellerDecision(
      decision({ replyText: "Cum vă numiți? Care este adresa?" }),
      context(),
    );
    expect(issueCodes(result)).toContain("too_many_questions");
  });

  test("rejects language switch", () => {
    const result = validateSellerDecision(
      decision({ language: "RU", replyText: "Как вас зовут?" }),
      context(),
    );
    expect(issueCodes(result)).toContain("wrong_language");
  });

  test("rejects exposing an internal SKU code to the customer", () => {
    const result = validateSellerDecision(
      decision({ replyText: "Ce variantă doriți: ME1010 sau 111157?" }),
      context(),
    );
    expect(issueCodes(result)).toContain("internal_sku_exposed");
  });

  test("rejects disallowed discount", () => {
    const result = validateSellerDecision(
      decision({ replyText: "Vă ofer o reducere de 20%. Cum vă numiți?" }),
      context(),
    );
    expect(issueCodes(result)).toContain("disallowed_discount");
  });

  test("rejects medical advice", () => {
    const result = validateSellerDecision(
      decision({ replyText: "Crema tratează rana. Cum vă numiți?" }),
      context(),
    );
    expect(issueCodes(result)).toContain("medical_claim");
  });

  test("accepts one grounded question in the customer's language", () => {
    const result = validateSellerDecision(
      decision({ replyText: "Prețul este 249 lei. Care sunt numele și prenumele?" }),
      context(),
    );
    expect(Array.isArray(result)).toBe(false);
    expect(result).toMatchObject({
      action: "collect_order_field",
      language: "RO",
      sendable: true,
      validationIssues: [],
    });
  });

  test("accepts a grounded price from available offers while the variant SKU is unresolved", () => {
    const baseFamilyContext = context();
    delete baseFamilyContext.selectedOffer;
    const knownOrder = { productName: "Stick Kakashow", quantity: 1 };
    const familyContext: SellerContext = {
      ...baseFamilyContext,
      facts: deriveConversationState({
        messages: [{ role: "customer", text: "Cât costă?" }],
        knownOrder,
      }),
      availableOffers: [
        { sourceId: "ad-route:stick", sku: "C435-1", quantity: 1, price: 269 },
        { sourceId: "ad-route:stick", sku: "C435-2", quantity: 1, price: 269 },
      ],
      sourceIds: ["ad-route:stick"],
      allowedSkus: ["C435-1", "C435-2"],
      variantLabels: { "C435-1": "Ivory", "C435-2": "Natural" },
    };
    const result = validateSellerDecision(
      decision({
        replyText: "Prețul este 269 lei. Preferați Ivory sau Natural?",
        factsUsed: [{ sourceId: "ad-route:stick", kind: "price", value: 269 }],
        missingOrderField: "productSku",
      }),
      familyContext,
    );

    expect(Array.isArray(result)).toBe(false);
    expect(result).toMatchObject({
      action: "collect_order_field",
      sendable: true,
      validationIssues: [],
    });
  });

  const genericClarifications: Array<{ language: "RO" | "RU"; replyText: string }> = [
    { language: "RO", replyText: "Ce produs vă interesează?" },
    { language: "RO", replyText: "Ce produs vă interesează." },
    { language: "RO", replyText: "Care produs vă interesează?" },
    { language: "RO", replyText: "Despre ce produs doriți detalii?" },
    { language: "RO", replyText: "Pentru ce produs doriți detalii?" },
    { language: "RO", replyText: "La ce produs vă referiți?" },
    { language: "RU", replyText: "Какой товар вас интересует?" },
    { language: "RU", replyText: "Какой именно товар вас интересует?" },
    { language: "RU", replyText: "Какой продукт вам нужен?" },
    { language: "RU", replyText: "О каком товаре вы спрашиваете?" },
  ];

  for (const { language, replyText } of genericClarifications) {
    test(`rejects generic product clarification: ${replyText}`, () => {
      const groundedContext = context();
      groundedContext.facts = { ...groundedContext.facts, language };
      const result = validateSellerDecision(
        decision({
          action: "reply",
          language,
          replyText,
          factsUsed: [],
        }),
        groundedContext,
      );

      expect(issueCodes(result), replyText).toContain("redundant_product_clarification");
    });
  }

  test("accepts an explicit shade question for a known Stick with multiple identical offers", () => {
    const familyContext: SellerContext = {
      ...context(),
      facts: deriveConversationState({
        messages: [{ role: "customer", text: "Ce nuanțe sunt disponibile?" }],
        knownOrder: { quantity: 1 },
      }),
      availableOffers: [
        { sourceId: "ad-route:stick", sku: "C435-1", quantity: 1, price: 269 },
        { sourceId: "ad-route:stick", sku: "C435-2", quantity: 1, price: 269 },
      ],
      sourceIds: ["ad-route:stick"],
      allowedSkus: ["C435-1", "C435-2"],
      variantLabels: { "C435-1": "Ivory", "C435-2": "Natural" },
    };
    delete familyContext.selectedOffer;
    const result = validateSellerDecision(
      decision({
        action: "collect_order_field",
        replyText: "Ce nuanță preferați: Ivory sau Natural?",
        factsUsed: [],
        missingOrderField: "productSku",
      }),
      familyContext,
    );

    expect(Array.isArray(result)).toBe(false);
    expect(result).toMatchObject({
      action: "collect_order_field",
      sendable: true,
      validationIssues: [],
    });
  });
});
