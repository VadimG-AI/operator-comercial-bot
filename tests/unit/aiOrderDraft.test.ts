import { describe, expect, test } from "vitest";

import {
  buildAiOrderDraft,
  extractCustomerOrderFields,
  type AiOrderDraftInput,
} from "../../src/orders/aiOrderDraft.js";
import type { RuntimeKnowledge } from "../../src/ai/runtimeKnowledge.js";
import type { SalesState } from "../../src/conversation/salesState.js";

const knowledge: RuntimeKnowledge = {
  products: [
    { sku: "SKU-1", name: "Produs aprobat", status: "active", sourceId: "p1" },
  ],
  offers: [
    {
      sku: "SKU-1",
      quantity: 3,
      price: 560,
      deliveryIncluded: true,
      status: "active",
      sourceId: "o1",
    },
  ],
  rules: [],
  adRoutes: [],
};

function draftInput(overrides: Partial<AiOrderDraftInput> = {}): AiOrderDraftInput {
  return {
    inboundMessageId: "inbound-1",
    conversationId: "conversation-1",
    messages: [
      { role: "assistant", text: "3 bucăți costă 560 lei. Doriți oferta?" },
      { role: "customer", text: "Da, accept oferta de 3 bucăți." },
      { role: "customer", text: "Sunt Ana Popescu, telefon 060000000." },
      { role: "customer", text: "Adresa: Chișinău, str. Decebal 10." },
    ],
    productSku: "SKU-1",
    quantity: 3,
    offerAccepted: true,
    createdAt: new Date("2026-11-06T12:00:00.000Z"),
    ...overrides,
  };
}

function cumulativeSalesState(overrides: Partial<SalesState> = {}): SalesState {
  const now = new Date("2026-11-08T10:00:00.000Z");
  return {
    conversationId: "conversation-1",
    owner: "ai",
    ownerSource: "system",
    ownerUntil: null,
    productSku: "SKU-1",
    productName: "Produs aprobat",
    productSourceId: "product-1",
    productConfidence: 1,
    quantity: 3,
    acceptedOfferTotal: 560,
    customerName: "Ana Popescu",
    phone: "060000000",
    deliveryAddress: "Chișinău, str. Decebal 10",
    deliveryMethod: "courier",
    isTransnistria: false,
    confirmedByCustomer: true,
    lastInboundMessageId: "inbound-previous",
    lastDecisionId: "decision-previous",
    version: 2,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("AI order draft", () => {
  test("uses_the_Meta_profile_name_for_an_ordinary_local_delivery", () => {
    const result = buildAiOrderDraft(
      draftInput({
        profileName: "Vera Cernegal",
        messages: [
          { role: "customer", text: "Da, accept oferta de 3 bucăți." },
          { role: "customer", text: "Telefon 060000000." },
          { role: "customer", text: "Adresa: Chișinău, str. Decebal 10." },
        ],
      }),
      knowledge,
    );

    expect(result).toMatchObject({
      valid: true,
      draft: { order: { customerName: "Vera Cernegal" } },
    });
  });

  test("builds_a_draft_from_accumulated_order_fields_when_recent_messages_only_contain_confirmation", () => {
    const input = Object.assign(
      draftInput({
        messages: [{ role: "customer", text: "Da, confirm comanda." }],
        productSku: null,
        quantity: null,
        acceptedOfferTotal: null,
      }),
      { salesState: cumulativeSalesState() },
    );

    const result = buildAiOrderDraft(input, knowledge);

    expect(result).toMatchObject({
      valid: true,
      draft: {
        order: {
          customerName: "Ana Popescu",
          phone: "060000000",
          address: "Chișinău, str. Decebal 10",
          items: [{ sku: "SKU-1", quantity: 3 }],
        },
      },
    });
  });

  test("creates_a_draft_after_explicit_purchase_intent_without_a_separate_confirmation", () => {
    const input = Object.assign(
      draftInput(),
      { salesState: cumulativeSalesState({ confirmedByCustomer: false }) },
    );

    const result = buildAiOrderDraft(input, knowledge);

    expect(result).toMatchObject({ valid: true, draft: { order: { items: [{ sku: "SKU-1", quantity: 3 }] } } });
  });

  test("treats_the_customer_statement_that_she_wants_to_try_the_product_as_purchase_intent", () => {
    const input = Object.assign(
      draftInput({
        messages: [
          { role: "customer", text: "Dorec sa probez 1 buc." },
          { role: "customer", text: "Telefon 060000000. Adresa: Chișinău, str. Decebal 10." },
        ],
      }),
      { salesState: cumulativeSalesState({ confirmedByCustomer: false }) },
    );

    expect(buildAiOrderDraft(input, knowledge)).toMatchObject({ valid: true });
  });

  test("treats_a_one_piece_for_a_start_answer_as_purchase_intent", () => {
    const input = Object.assign(
      draftInput({
        messages: [
          { role: "assistant", text: "Câte bucăți doriți?" },
          { role: "customer", text: "Pentru început -1 bucată pentru verificare. Mulțumesc!" },
          { role: "customer", text: "Telefon 060000000. Adresa: Chișinău, str. Decebal 10." },
        ],
      }),
      { salesState: cumulativeSalesState({ confirmedByCustomer: false }) },
    );

    expect(buildAiOrderDraft(input, knowledge)).toMatchObject({ valid: true });
  });

  test("a_later_cancellation_overrides_an_earlier_purchase_intent", () => {
    const result = buildAiOrderDraft(
      draftInput({
        messages: [
          { role: "customer", text: "Doresc 3 creme." },
          { role: "customer", text: "Nu mai vreau să comand." },
        ],
        salesState: cumulativeSalesState({ confirmedByCustomer: false }),
      }),
      knowledge,
    );

    expect(result).toEqual({ valid: false, reasons: ["missing_explicit_acceptance"] });
  });

  test("does_not_create_a_draft_from_a_question_and_delivery_details", () => {
    const result = buildAiOrderDraft(
      draftInput({
        messages: [
          { role: "customer", text: "Cât costă Produsul aprobat?" },
          { role: "customer", text: "Telefon 060000000." },
          { role: "customer", text: "Adresa: Chișinău, str. Decebal 10." },
        ],
        salesState: cumulativeSalesState({ confirmedByCustomer: false }),
      }),
      knowledge,
    );

    expect(result).toEqual({ valid: false, reasons: ["missing_explicit_acceptance"] });
  });

  test("rejects_courier_delivery_to_Transnistria_even_when_order_fields_are_complete", () => {
    const input = Object.assign(
      draftInput({
        messages: [
          { role: "customer", text: "Da, accept oferta de 3 bucăți." },
          { role: "customer", text: "Sunt Ana Popescu, telefon 060000000." },
          { role: "customer", text: "Adresa: Tiraspol, str. Lenin 10." },
        ],
      }),
      {
        salesState: cumulativeSalesState({
          deliveryAddress: "Tiraspol, str. Lenin 10",
          deliveryMethod: "courier",
          isTransnistria: true,
        }),
      },
    );

    const result = buildAiOrderDraft(input, knowledge);

    expect(result).toEqual({ valid: false, reasons: ["unsupported_delivery_method"] });
  });

  test("requires_an_explicit_full_name_when_the_customer_requests_postal_delivery", () => {
    const result = buildAiOrderDraft(
      draftInput({
        profileName: "Vera Cernegal",
        messages: [
          { role: "customer", text: "Da, accept oferta de 3 bucăți și vreau livrarea prin poștă." },
          { role: "customer", text: "Telefon 060000000." },
          { role: "customer", text: "Adresa: satul Costești, raionul Ialoveni." },
        ],
      }),
      knowledge,
    );

    expect(result).toMatchObject({
      valid: false,
      reasons: expect.arrayContaining(["missing_customer_name"]),
    });
  });

  test("requires_an_explicit_full_name_for_Transnistria_and_accepts_it_when_given", () => {
    const missing = buildAiOrderDraft(
      draftInput({
        profileName: "vera_skin",
        messages: [
          { role: "customer", text: "Da, accept oferta de 3 bucăți." },
          { role: "customer", text: "Telefon 060000000." },
          { role: "customer", text: "Adresa: Tiraspol, str. Lenin 10." },
        ],
      }),
      knowledge,
    );
    expect(missing).toMatchObject({
      valid: false,
      reasons: expect.arrayContaining(["missing_customer_name"]),
    });

    const complete = buildAiOrderDraft(
      draftInput({
        profileName: "vera_skin",
        messages: [
          { role: "customer", text: "Da, accept oferta de 3 bucăți." },
          { role: "customer", text: "Mă numesc Vera Cernegal, telefon 060000000." },
          { role: "customer", text: "Adresa: Tiraspol, str. Lenin 10." },
        ],
      }),
      knowledge,
    );
    expect(complete).toMatchObject({
      valid: true,
      draft: { order: { customerName: "Vera Cernegal" } },
    });
  });

  test("extracts_customer_fields_from_one_message_and_ignores_assistant_text", () => {
    expect(
      extractCustomerOrderFields([
        { role: "assistant", text: "Pagina: Ana Popescu, 060000000, Chișinău" },
        {
          role: "customer",
          text: "Sunt Ana Popescu, tel. 060000000, adresa: str. Decebal 10, Chișinău.",
        },
      ]),
    ).toEqual({
      customerName: "Ana Popescu",
      phone: "060000000",
      address: "str. Decebal 10, Chișinău",
    });
  });

  test("prefers_explicit_name_and_address_over_origin_statement_and_question", () => {
    expect(
      extractCustomerOrderFields([
        { role: "customer", text: "Sunt din Chișinău. Livrați aici?" },
        { role: "customer", text: "Sunt Ana Popescu, telefon 060000000." },
        { role: "customer", text: "Adresa: str. Decebal 10, Chișinău." },
      ]),
    ).toEqual({
      customerName: "Ana Popescu",
      phone: "060000000",
      address: "str. Decebal 10, Chișinău",
    });
  });

  test("combines_standalone_locality_with_explicit_street_address_without_duplicate", () => {
    expect(
      extractCustomerOrderFields([
        { role: "customer", text: "Chișinău" },
        { role: "customer", text: "Adresa: str. Decebal 10" },
      ]),
    ).toEqual({ address: "Chișinău, str. Decebal 10" });

    expect(
      extractCustomerOrderFields([
        { role: "customer", text: "Chișinău" },
        { role: "customer", text: "Adresa: Chișinău, str. Decebal 10" },
      ]),
    ).toEqual({ address: "Chișinău, str. Decebal 10" });

    expect(
      extractCustomerOrderFields([
        { role: "customer", text: "mun. Chișinău" },
        { role: "customer", text: "Adresa: str. Decebal 10" },
      ]),
    ).toEqual({ address: "mun. Chișinău, str. Decebal 10" });

    expect(
      extractCustomerOrderFields([
        { role: "customer", text: "satul Costești" },
        { role: "customer", text: "Adresa: str. Decebal 10" },
      ]),
    ).toEqual({ address: "satul Costești, str. Decebal 10" });
  });

  test("fails_closed_when_origin_and_delivery_question_are_the_only_address_context", () => {
    const result = buildAiOrderDraft(
      draftInput({
        messages: [
          { role: "customer", text: "Da, accept oferta de 3 bucăți." },
          { role: "customer", text: "Sunt Ana Popescu, telefon 060000000." },
          { role: "customer", text: "Sunt din Chișinău. Livrați aici?" },
        ],
      }),
      knowledge,
    );

    expect(result).toMatchObject({ valid: false, reasons: expect.arrayContaining(["missing_address"]) });
  });

  test("extracts_name_phone_and_address_split_across_customer_messages", () => {
    expect(
      extractCustomerOrderFields([
        { role: "customer", text: "Mă numesc Ana Popescu." },
        { role: "assistant", text: "Trimiteți numele și adresa completă." },
        { role: "customer", text: "Telefon: +373 60 123 456" },
        { role: "customer", text: "Chișinău" },
        { role: "customer", text: "str. Decebal 10" },
        { role: "assistant", text: "Adresa paginii: bd. Dacia 1" },
      ]),
    ).toEqual({
      customerName: "Ana Popescu",
      phone: "+373 60 123 456",
      address: "Chișinău, str. Decebal 10",
    });
  });

  test("extracts_a_free_form_Russian_name_and_Transnistria_address", () => {
    expect(
      extractCustomerOrderFields([
        { role: "customer", text: "Мне лучше заранее сообщать я дома поздно бываю Соловьева Надежда" },
        { role: "customer", text: "Суклея рабочая 6" },
      ]),
    ).toEqual({
      customerName: "Соловьева Надежда",
      address: "Суклея рабочая 6",
    });
  });

  test("fails_closed_when_address_is_missing", () => {
    const result = buildAiOrderDraft(
      draftInput({ messages: [
        { role: "customer", text: "Vreau să comand Produsul aprobat." },
        { role: "customer", text: "Sunt Ana Popescu, 060000000" },
      ] }),
      knowledge,
    );

    expect(result).toMatchObject({ valid: false, reasons: ["missing_address"] });
  });

  test("fails_closed_when_no_exact_active_sku_quantity_offer_exists", () => {
    const result = buildAiOrderDraft(draftInput({ productSku: "UNKNOWN" }), knowledge);

    expect(result).toMatchObject({ valid: false, reasons: ["unknown_sku"] });
  });

  test("fails_closed_when_master_has_no_offer_for_the_requested_quantity", () => {
    const result = buildAiOrderDraft(draftInput({ quantity: 2 }), knowledge);

    expect(result).toMatchObject({ valid: false, reasons: ["unknown_offer"] });
  });

  test("fails_closed_without_explicit_offer_acceptance", () => {
    const result = buildAiOrderDraft(draftInput({ offerAccepted: false }), knowledge);

    expect(result).toMatchObject({
      valid: false,
      reasons: ["missing_explicit_acceptance"],
    });
  });

  test("fails_closed_when_customer_mentions_a_conflicting_offer_price", () => {
    const result = buildAiOrderDraft(
      draftInput({
        messages: [
          { role: "assistant", text: "3 bucăți costă 560 lei." },
          { role: "customer", text: "Da, accept 3 bucăți la 550 lei." },
          { role: "customer", text: "Sunt Ana Popescu, 060000000." },
          { role: "customer", text: "Adresa: Chișinău, str. Decebal 10." },
        ],
      }),
      knowledge,
    );

    expect(result).toMatchObject({ valid: false, reasons: ["contradictory_price"] });
  });

  test("builds_pending_order_with_exact_bundle_total_and_stable_meta_key", () => {
    const result = buildAiOrderDraft(draftInput(), knowledge);

    expect(result).toMatchObject({
      valid: true,
      draft: {
        inboundMessageId: "inbound-1",
        conversationId: "conversation-1",
        sourceOrderId: "meta:inbound-1",
        order: {
          externalKey: "meta:inbound-1",
          source: "F",
          customerName: "Ana Popescu",
          phone: "060000000",
          address: "Chișinău, str. Decebal 10",
          totalAmount: 560,
          items: [
            { sku: "SKU-1", quantity: 3, unitPrice: 186.67, offerTotal: 560 },
          ],
        },
      },
    });
  });
});

describe("AI order draft from an ad route offer", () => {
  const vacuumRoute = {
    adId: "ad-vacuum",
    productName: "Aparat de masaj corporal cu vacuum",
    allowedSkus: ["10139602"],
    shades: {},
    customerTerms: [],
    offers: [{ quantity: 1, price: 590, deliveryIncluded: true }],
    bundles: [{
      total: 690,
      lines: [
        { sku: "10139602", quantity: 1, price: 510 },
        { sku: "DS5194-1", quantity: 1, price: 180 },
      ],
    }],
    sourceId: "ad-route:ad-vacuum",
  };
  const avocadoRoute = {
    adId: "ad-avocado",
    productName: "Crema Avocado",
    allowedSkus: ["SD40985"],
    shades: {},
    customerTerms: [],
    offers: [{ quantity: 3, price: 538, deliveryIncluded: true }],
    sourceId: "ad-route:ad-avocado",
  };
  const routeKnowledge: RuntimeKnowledge = {
    products: [
      { sku: "10139602", name: "Aparat de masaj corporal 12 -viteze", status: "active", sourceId: "p1" },
      { sku: "DS5194-1", name: "Gel-ulei de corp cu Aloe Vera – 200 ml", status: "active", sourceId: "p2" },
      { sku: "SD40985", name: "Crema Avocado", status: "active", sourceId: "p3" },
    ],
    offers: [
      { sku: "10139602", quantity: 1, price: 630, deliveryIncluded: false, status: "active", sourceId: "o1" },
      { sku: "DS5194-1", quantity: 1, price: 230, deliveryIncluded: false, status: "active", sourceId: "o2" },
      { sku: "SD40985", quantity: 3, price: 590, deliveryIncluded: true, status: "active", sourceId: "o3" },
    ],
    rules: [],
    adRoutes: [vacuumRoute, avocadoRoute],
  };
  const customer = [
    { role: "customer" as const, text: "Vreau să comand produsele din ofertă." },
    { role: "customer" as const, text: "Sunt Ana Popescu, telefon 060000000." },
    { role: "customer" as const, text: "Adresa: Chișinău, str. Decebal 10." },
  ];

  test("registers the device alone at the ad price, not the Price sheet price", () => {
    const result = buildAiOrderDraft(draftInput({
      messages: customer, productSku: "10139602", quantity: 1, adId: "ad-vacuum", acceptedOfferTotal: 590,
    }), routeKnowledge);
    expect(result).toMatchObject({
      valid: true,
      draft: { order: { totalAmount: 590, items: [{ sku: "10139602", quantity: 1, unitPrice: 590, offerTotal: 590 }] } },
    });
  });

  test("registers the complete set as device 510 plus lotion 180", () => {
    const result = buildAiOrderDraft(draftInput({
      messages: customer, productSku: "10139602", quantity: 1, adId: "ad-vacuum", acceptedOfferTotal: 690,
    }), routeKnowledge);
    expect(result).toMatchObject({
      valid: true,
      draft: {
        order: {
          totalAmount: 690,
          items: [
            { sku: "10139602", quantity: 1, unitPrice: 510, offerTotal: 510 },
            { sku: "DS5194-1", quantity: 1, unitPrice: 180, offerTotal: 180 },
          ],
        },
      },
    });
  });

  test("registers Avocado 3 pieces at the ad price 538", () => {
    const result = buildAiOrderDraft(draftInput({
      messages: customer, productSku: "SD40985", quantity: 3, adId: "ad-avocado", acceptedOfferTotal: 538,
    }), routeKnowledge);
    expect(result).toMatchObject({ valid: true, draft: { order: { totalAmount: 538 } } });
  });

  test("fails closed when the accepted total matches no offer of the ad", () => {
    const result = buildAiOrderDraft(draftInput({
      messages: customer, productSku: "10139602", quantity: 1, adId: "ad-vacuum", acceptedOfferTotal: 630,
    }), routeKnowledge);
    expect(result).toEqual({ valid: false, reasons: ["accepted_total_mismatch"] });
  });

  test("keeps the Price sheet offer without an ad", () => {
    const result = buildAiOrderDraft(draftInput({
      messages: customer, productSku: "10139602", quantity: 1,
    }), routeKnowledge);
    expect(result).toMatchObject({ valid: true, draft: { order: { totalAmount: 630 } } });
  });

  test("uses the conversation snapshot price after the catalog and ad route changed", () => {
    const offerSnapshot = {
      conversationId: "conversation-1",
      version: 1,
      productName: "Aparat istoric",
      productSkus: ["10139602"],
      offers: [{ sku: "10139602", quantity: 1, productPrice: 260, deliveryPrice: 0, totalPrice: 260, deliveryIncluded: true }],
      bundles: [],
      currency: "MDL" as const,
      sourceKind: "ad" as const,
      sourceId: "ad-route:historic-260-v1",
      sourceMessageId: "referral-1",
      sourceObservedAt: new Date("2026-10-01T10:00:00.000Z"),
      changeReason: "verified_backfill" as const,
      createdAt: new Date("2026-11-09T10:00:00.000Z"),
    };
    const result = buildAiOrderDraft(draftInput({
      messages: customer,
      productSku: "10139602",
      quantity: 1,
      acceptedOfferTotal: 260,
      offerSnapshot,
    } as Partial<AiOrderDraftInput>), routeKnowledge);

    expect(result).toMatchObject({
      valid: true,
      draft: {
        order: {
          totalAmount: 260,
          items: [{ sku: "10139602", productName: "Aparat istoric", offerTotal: 260 }],
        },
      },
    });
  });

  test("does not fall back to the current catalog when a snapshot exists but does not match", () => {
    const result = buildAiOrderDraft(draftInput({
      messages: customer,
      productSku: "10139602",
      quantity: 1,
      acceptedOfferTotal: 630,
      offerSnapshot: {
        conversationId: "conversation-1",
        version: 1,
        productName: "Aparat istoric",
        productSkus: ["10139602"],
        offers: [{ sku: "10139602", quantity: 1, productPrice: 260, deliveryPrice: 0, totalPrice: 260, deliveryIncluded: true }],
        bundles: [],
        currency: "MDL",
        sourceKind: "ad",
        sourceId: "ad-route:historic-260-v1",
        sourceMessageId: "referral-1",
        sourceObservedAt: new Date("2026-10-01T10:00:00.000Z"),
        changeReason: "verified_backfill",
        createdAt: new Date("2026-11-09T10:00:00.000Z"),
      },
    } as Partial<AiOrderDraftInput>), routeKnowledge);

    expect(result).toEqual({ valid: false, reasons: ["offer_snapshot_mismatch"] });
  });
});
