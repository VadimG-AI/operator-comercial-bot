import { describe, expect, test } from "vitest";

import { buildSellerContext, type SellerContext } from "../../src/ai/contextBuilder.js";
import { deriveConversationState } from "../../src/ai/conversationState.js";
import { buildOpenAiSellerInput, sellerSystemPrompt } from "../../src/ai/openAiClient.js";
import { parseRuntimeKnowledge, resolveRuntimeContext } from "../../src/ai/runtimeKnowledge.js";
import type { ModelDecision } from "../../src/ai/types.js";
import { validateSellerDecision } from "../../src/ai/validateDecision.js";

const products = {
  products: [
    {
      sku: "ME1010",
      name: "Crem crapaturi călcâie",
      description: "Cremă reparatoare pentru picioare\n\nRepară pielea crăpată și uscată.",
      status: "active",
      sourceId: "product:ME1010",
    },
  ],
};
const offers = {
  offers: {
    productOffers: [
      { sku: "ME1010", quantity: 3, price: 560, deliveryIncluded: true, status: "active", sourceId: "Price!D99:F99" },
      { sku: "ME1010", quantity: 1, price: 265, deliveryIncluded: false, status: "active", sourceId: "Price!D99:F99" },
      { sku: "ME1010", quantity: 2, price: 450, deliveryIncluded: true, status: "active", sourceId: "Price!D99:F99" },
      { sku: "ME1010", quantity: 4, price: 700, deliveryIncluded: true, status: "inactive", sourceId: "Price!old" },
    ],
  },
};
const policies = {
  policies: {
    usageBySku: [
      {
        sku: "ME1010",
        denumire_canonica: "Crem crapaturi călcâie",
        instructiune_verificata: "Aplicați seara.",
        status: "OK",
        regula_ai: "Nu adăugați instrucțiuni.",
        sursa: "policy:ME1010",
      },
    ],
    faq: [],
    claimControls: [],
    approvedResponses: [],
    handoffRules: [],
  },
};
const adRoutes = {
  routes: [
    {
      adId: "120251174760510361",
      productName: "Stick Kakashow",
      allowedSkus: ["C435-1", "C435-2"],
      shades: { Ivory: "C435-1", Natural: "C435-2" },
      customerTerms: ["stick"],
      offers: [
        { quantity: 2, price: 420, deliveryIncluded: true },
        { quantity: 1, price: 269, deliveryIncluded: false },
      ],
      sourceId: "ad-route:120251174760510361",
    },
  ],
};
const knowledge = parseRuntimeKnowledge(products, offers, policies, adRoutes);

describe("price list for product and price questions", () => {
  test("gives every active offer sorted by quantity without exposing the raw description", () => {
    const context = resolveRuntimeContext(
      [{ role: "customer", text: "Cât costă crema pentru călcâie ME1010?" }],
      knowledge,
    );

    expect(context.priceList.map((offer) => [offer.quantity, offer.price, offer.deliveryIncluded]))
      .toEqual([[1, 265, false], [2, 450, true], [3, 560, true]]);
    expect(context.productDescription).toBeUndefined();
    expect(context.usagePolicy).toMatchObject({
      status: "OK",
      instruction: "Aplicați seara.",
      sourceId: "policy:ME1010",
    });
  });

  test("keeps the full price list even when an older message named a quantity", () => {
    const context = resolveRuntimeContext(
      [
        { role: "customer", text: "2 buc ME1010" },
        { role: "customer", text: "Cât costă?" },
      ],
      knowledge,
    );

    expect(context.priceList.map((offer) => offer.quantity)).toEqual([1, 2, 3]);
  });

  test("gives every offer of an approved ad route", () => {
    const context = resolveRuntimeContext(
      [{ role: "customer", text: "Cât costă?" }],
      knowledge,
      { adId: "120251174760510361" },
    );

    expect(context.priceList.map((offer) => [offer.quantity, offer.price]))
      .toEqual([[1, 269], [2, 420]]);
    expect(context.priceList.every((offer) => offer.sourceId === "ad-route:120251174760510361")).toBe(true);
  });

  test("passes the price list and delivery fee without a raw product description", () => {
    const runtime = resolveRuntimeContext(
      [{ role: "customer", text: "Cât costă ME1010?" }],
      knowledge,
    );
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Cât costă ME1010?" }],
      knownOrder: runtime.knownOrder,
    });
    const context = buildSellerContext({
      facts,
      entryOffers: [],
      catalogOffers: runtime.catalogOffers,
      rules: [],
      priorOrders: [],
      allowedSkus: runtime.allowedSkus,
      priceList: runtime.priceList,
      ...(runtime.productDescription === undefined ? {} : { productDescription: runtime.productDescription }),
    });
    const input = buildOpenAiSellerInput(context);

    expect(context.sourceIds).toContain("Price!D99:F99");
    expect(input.priceList).toEqual([
      { quantity: 1, price: 265, deliveryIncluded: false, deliveryFee: 40 },
      { quantity: 2, price: 450, deliveryIncluded: true, deliveryFee: 0 },
      { quantity: 3, price: 560, deliveryIncluded: true, deliveryFee: 0 },
    ]);
    expect(input.productDescription).toBeNull();
    expect(sellerSystemPrompt("v")).toContain("Prețul este:");
    expect(sellerSystemPrompt("v")).toContain("Doriți să plasați comanda sau mai aveți nevoie de detalii?");
  });
});

function priceContext(): SellerContext {
  return {
    facts: deriveConversationState({
      messages: [{ role: "customer", text: "Cât costă?" }],
      knownOrder: { productSku: "ME1010" },
    }),
    sourcePriority: ["entry_offer", "approved_catalog", "conversation_memory", "skin_look_rules", "prior_orders"],
    selectedOffer: { sourceId: "Price!D99:F99", sku: "ME1010", quantity: 1, price: 265 },
    availableOffers: [{ sourceId: "Price!D99:F99", sku: "ME1010", quantity: 1, price: 265 }],
    priceList: [
      { sourceId: "Price!D99:F99", sku: "ME1010", quantity: 1, price: 265, deliveryIncluded: false },
      { sourceId: "Price!D99:F99", sku: "ME1010", quantity: 2, price: 450, deliveryIncluded: true },
      { sourceId: "Price!D99:F99", sku: "ME1010", quantity: 3, price: 560, deliveryIncluded: true },
    ],
    rules: [],
    priorOrders: [],
    sourceIds: ["Price!D99:F99"],
    allowedSkus: ["ME1010"],
    variantLabels: {},
  };
}

function priceReply(replyText: string, prices: number[]): ModelDecision {
  return {
    action: "reply",
    language: "RO",
    replyText,
    factsUsed: prices.map((value) => ({ sourceId: "Price!D99:F99", kind: "price" as const, value })),
    tokenUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

describe("validating price-list replies", () => {
  test("accepts the full list with the single-unit delivery fee", () => {
    const result = validateSellerDecision(
      priceReply(
        "Cremă reparatoare pentru picioare, repară pielea crăpată.\nPrețul este:\n1 buc – 265 lei + livrare 40 lei\n2 buc – 450 lei + LIVRARE GRATUITĂ\n3 buc – 560 lei + LIVRARE GRATUITĂ\nDoriți să plasați comanda sau mai aveți nevoie de detalii?",
        [265, 40, 450, 560],
      ),
      priceContext(),
    );

    expect(Array.isArray(result)).toBe(false);
  });

  test("rejects a price reply that quotes only one of the offers", () => {
    const result = validateSellerDecision(
      priceReply("Prețul pentru 2 bucăți este 450 lei, cu livrarea inclusă.", [450]),
      priceContext(),
    );

    expect(Array.isArray(result) ? result.map((issue) => issue.code) : []).toContain(
      "incomplete_price_list",
    );
  });
});

describe("ad routes priced from the Price sheet", () => {
  test("a route without its own offers uses the catalog offers of its product", () => {
    const routed = parseRuntimeKnowledge(products, offers, policies, {
      routes: [
        {
          adId: "120249496864330361",
          productName: "Crem crapaturi călcâie",
          allowedSkus: ["ME1010"],
          shades: {},
          customerTerms: ["crema picioare"],
          sourceId: "ad-route:120249496864330361",
        },
      ],
    });
    const context = resolveRuntimeContext(
      [{ role: "customer", text: "Preț?" }],
      routed,
      { adId: "120249496864330361" },
    );

    expect(context.priceList.map((offer) => [offer.quantity, offer.price, offer.deliveryIncluded]))
      .toEqual([[1, 265, false], [2, 450, true], [3, 560, true]]);
    expect(context.catalogOffers.map((offer) => offer.price)).toEqual([265]);
    expect(context.productDescription).toBeUndefined();
  });

  test("refuses a route whose product has no active offers in the sheet", () => {
    expect(() =>
      parseRuntimeKnowledge(products, offers, policies, {
        routes: [
          {
            adId: "120249496864330362",
            productName: "Necunoscut",
            allowedSkus: ["NOPE-1"],
            shades: {},
            customerTerms: ["necunoscut"],
            sourceId: "ad-route:120249496864330362",
          },
        ],
      }),
    ).toThrow(/no active catalog offers/);
  });
});

describe("dialogue stages decided on 03.11.2026", () => {
  test("a bare 'Da' with a known product asks the quantity before personal data", async () => {
    const { evaluateSafety } = await import("../../src/ai/safetyRules.js");
    const runtime = resolveRuntimeContext([{ role: "customer", text: "Da" }], knowledge, {
      adId: "120251174760510361",
    });
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Da" }],
      knownOrder: { ...runtime.knownOrder, productSku: "C435-1" },
    });

    expect(evaluateSafety(facts)).toMatchObject({
      action: "collect_order_field",
      missingOrderField: "quantity",
    });
  });

  test("the prompt forbids repeating prices already given", () => {
    expect(sellerSystemPrompt("v")).toContain("seller-playbook-v2");
    expect(sellerSystemPrompt("v")).toContain("do not repeat any price");
    expect(sellerSystemPrompt("v")).toContain("Câte bucăți doriți?");
  });

  test("follow-up texts name the product, carry no price and ask one question", async () => {
    const { followUpText } = await import("../../src/workers/followUpJob.js");
    for (const step of [1, 2] as const) {
      for (const language of ["RO", "RU"] as const) {
        const text = followUpText(language, step, "Crema Dragon Blood");
        if (language === "RO") expect(text).toContain("Crema Dragon Blood");
        else expect(text).not.toMatch(/[ăâîșțşţ]/iu);
        expect(text).not.toMatch(/\d+\s*(?:lei|лей)/iu);
        expect((text.match(/\?/g) ?? []).length).toBe(1);
      }
    }
  });
});

test("recognises a singular 'bucată' as an explicit quantity", () => {
  const context = resolveRuntimeContext([{ role: "customer", text: "Vreau ME1010, 1 bucată" }], knowledge);
  expect(context.knownOrder.quantity).toBe(1);
});

describe("owner playbook v2", () => {
  test("is loaded with the runtime knowledge and keeps the owner's fixed phrases", async () => {
    const { loadRuntimeKnowledge } = await import("../../src/ai/runtimeKnowledge.js");
    const playbook = loadRuntimeKnowledge(process.cwd()).playbook ?? "";
    for (const phrase of [
      "Doriți să plasați comanda sau mai aveți nevoie de detalii?",
      "Câte bucăți doriți?",
      "Nu afirmi că a fost înregistrată înainte ca fluxul tehnic de comandă să confirme acest lucru.",
      "Producătorul este Coreea.",
      "+37361288879",
      "Revin privind [produs]. Oferta este încă activă. Doriți să plasăm comanda?",
    ]) {
      expect(playbook).toContain(phrase);
    }
  });

  test("raw product descriptions are never exposed to the seller context", () => {
    const routed = parseRuntimeKnowledge(
      { products: [{ sku: "ME1010", name: "Crema", description: "Cremă antifungică pentru picioare. Repară pielea crăpată.", status: "active", sourceId: "p" }] },
      offers,
      policies,
      adRoutes,
    );
    const context = resolveRuntimeContext([{ role: "customer", text: "ME1010?" }], routed);
    expect(context.productDescription).toBeUndefined();
  });

  test("the validator rejects forbidden words and origin questions are answered, not handed off", async () => {
    const { evaluateSafety } = await import("../../src/ai/safetyRules.js");
    const result = validateSellerDecision(
      priceReply("Cremă antifungică. Prețul este: 1 buc – 265 lei + livrare 40 lei, 2 buc – 450 lei, 3 buc – 560 lei", [265, 40, 450, 560]),
      priceContext(),
    );
    expect(Array.isArray(result) ? result.map((issue) => issue.code) : []).toContain("playbook_forbidden_word");
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Din ce țară este produsul?" }],
      knownOrder: { productSku: "ME1010" },
    });
    expect(evaluateSafety(facts).action).not.toBe("handoff");
  });
});

describe("playbook v2 fixes after the real-model check", () => {
  test("an English message goes to an operator, Romanian and Russian do not", async () => {
    const { evaluateSafety } = await import("../../src/ai/safetyRules.js");
    const state = (text: string) =>
      deriveConversationState({ messages: [{ role: "customer", text }], knownOrder: { productSku: "ME1010" } });
    expect(evaluateSafety(state("Hello, how much is it?"))).toEqual({
      action: "handoff",
      handoffReason: "unsupported_language",
    });
    expect(evaluateSafety(state("Pret?")).action).not.toBe("handoff");
    expect(evaluateSafety(state("Сколько стоит?")).action).not.toBe("handoff");
  });

  test("after the client chose the quantity, quoting only the total is accepted", () => {
    const chosen = priceContext();
    chosen.facts = deriveConversationState({
      messages: [{ role: "customer", text: "Vreau 2 buc" }],
      knownOrder: { productSku: "ME1010", quantity: 2 },
    });
    const result = validateSellerDecision(
      priceReply("2 bucăți – 450 lei, livrare gratuită. Vă rog să ne lăsați numele și prenumele, localitatea cu adresa și numărul de telefon.", [450]),
      chosen,
    );
    expect(Array.isArray(result) ? result.map((issue) => issue.code) : []).not.toContain("incomplete_price_list");
  });
});

test("the order confirmation passes even if the model notes the total price without writing it", () => {
  const result = validateSellerDecision(
    priceReply("Vă mulțumim, comanda a fost înregistrată. Livrarea durează 1–3 zile lucrătoare. O zi frumoasă să aveți!", [450]),
    priceContext(),
  );
  expect(Array.isArray(result) ? result.map((issue) => issue.code) : []).not.toContain("missing_price_currency");
});

test("a phone number at the end of a message is not a quantity", () => {
  const context = resolveRuntimeContext(
    [{ role: "customer", text: "ME1010" }, { role: "customer", text: "069123456" }],
    knowledge,
  );
  expect(context.knownOrder.quantity).toBeUndefined();
});

test.each(["Спасибо,нет", "Нет", "Nu, mulțumesc", "Mulțumesc, nu", "nu"])(
  "'%s' is a refusal: no quantity question",
  async (text) => {
    const { evaluateSafety } = await import("../../src/ai/safetyRules.js");
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Pret?" }, { role: "assistant", text: "Prețul este…" }, { role: "customer", text }],
      knownOrder: { productSku: "ME1010" },
    });
    expect(facts.signals.purchaseDecline).toBe(true);
    expect(evaluateSafety(facts)).toEqual({ action: "reply" });
  },
);
