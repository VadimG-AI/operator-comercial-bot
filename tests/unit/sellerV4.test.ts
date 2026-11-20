import { readFileSync } from "node:fs";

import { describe, expect, test } from "vitest";

import {
  buildSellerV4RequestPayload,
  guardSellerV4Decision,
  sellerV4SystemPrompt,
  sellerV4DecisionSchema,
  type SellerV4Decision,
  type SellerV4Input,
} from "../../src/ai/sellerV4.js";
import {
  OpenAiSellerV4Client,
  type SellerV4ResponsesClient,
  type SellerV4ResponsesRequest,
} from "../../src/ai/openAiSellerV4Client.js";
import type { SalesState } from "../../src/conversation/salesState.js";

type ProductFixture = {
  sku: string;
  name: string;
  description: string;
  sourceId: string;
  status: string;
};

const realPlaybook = readFileSync(
  new URL("../../fixtures/catalog/seller-playbook.md", import.meta.url),
  "utf8",
);
const catalogFixtureFile = JSON.parse(
  readFileSync(new URL("../../fixtures/catalog/products.json", import.meta.url), "utf8"),
) as { source: string; products: ProductFixture[] };
const catalogFixture = catalogFixtureFile.products;
const realProduct = catalogFixture.find(
  (product) => product.sku === "10139602" && product.status === "active",
);
if (realProduct === undefined) throw new Error("real_product_fixture_missing");
const candidateProducts = [
  realProduct,
  ...catalogFixture.filter(
    (product) => product.status === "active" && product.sku !== realProduct.sku,
  ).slice(0, 4),
];

function candidate(product: ProductFixture) {
  return {
    sku: product.sku,
    title: product.name,
    summary: product.description.replace(/\s+/gu, " ").trim().slice(0, 240),
    sourceId: product.sourceId,
  };
}

const productCandidates = candidateProducts.map(candidate);
const primaryProduct = productCandidates[0]!;
const now = new Date("2026-11-08T10:00:00.000Z");

function salesState(overrides: Partial<SalesState> = {}): SalesState {
  return {
    conversationId: "conversation-1",
    owner: "ai",
    ownerSource: "system",
    ownerUntil: null,
    productSku: primaryProduct.sku,
    productName: primaryProduct.title,
    productSourceId: primaryProduct.sourceId,
    productConfidence: 1,
    quantity: 1,
    acceptedOfferTotal: 590,
    customerName: "Ana Popescu",
    phone: "060000000",
    deliveryAddress: "Chișinău, str. Decebal 10",
    deliveryMethod: "courier",
    isTransnistria: false,
    confirmedByCustomer: false,
    lastInboundMessageId: "inbound-1",
    lastDecisionId: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function sellerInput(overrides: Partial<SellerV4Input> = {}): SellerV4Input {
  return {
    salesState: salesState(overrides.salesState),
    productContext: {
      primary: primaryProduct,
      candidates: productCandidates,
      sourceId: primaryProduct.sourceId,
      confidence: 1,
      ...overrides.productContext,
    },
    attachmentContext: overrides.attachmentContext ?? { kind: "none" },
    messages: overrides.messages ?? [
      {
        role: "assistant",
        text: `${primaryProduct.title}, 1 buc. în total 590 lei. Confirmați comanda?`,
      },
      { role: "customer", text: "Da, confirm comanda." },
    ],
    playbook: overrides.playbook ?? realPlaybook,
    ...(overrides.profileName === undefined
      ? {}
      : { profileName: overrides.profileName }),
    ...(overrides.catalogOffers === undefined ? {} : { catalogOffers: overrides.catalogOffers }),
  };
}

function decision(overrides: Partial<SellerV4Decision> = {}): SellerV4Decision {
  return {
    action: "reply",
    replyText: "Prețul este 590 lei.",
    intent: "price_question",
    stage: "prices_already_given",
    orderPatch: {
      quantity: null,
      acceptedOfferTotal: null,
      customerName: null,
      phone: null,
      deliveryAddress: null,
      deliveryMethod: null,
      isTransnistria: null,
      confirmedByCustomer: null,
    },
    productPatch: { sku: null, title: null, sourceId: null, confidence: null },
    handoffReason: null,
    evidenceSourceIds: ["seller-playbook-v2", primaryProduct.sourceId],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    ...overrides,
  };
}

function modelDecision(overrides: Partial<Omit<SellerV4Decision, "tokenUsage">> = {}) {
  const { tokenUsage: _ignored, ...base } = decision();
  return { ...base, ...overrides };
}

function responseClient(
  parsed: unknown,
  requests: SellerV4ResponsesRequest[] = [],
): SellerV4ResponsesClient {
  return {
    responses: {
      async parse(request) {
        requests.push(request);
        return {
          output_parsed: parsed,
          usage: { input_tokens: 31, output_tokens: 7, total_tokens: 38 },
        };
      },
    },
  };
}

function userMessageText(request: SellerV4ResponsesRequest): string {
  const message = request.input.find((item) => item.role === "user");
  if (message === undefined) throw new Error("seller_v4_user_message_missing");
  if (typeof message.content === "string") return message.content;
  const textContent = message.content.find((item) => item.type === "input_text");
  if (textContent === undefined || textContent.type !== "input_text") {
    throw new Error("seller_v4_input_text_missing");
  }
  return textContent.text;
}

describe("SellerV4Decision schema", () => {
  test("requires_a_sales_stage_from_the_existing_pipeline_vocabulary", () => {
    const { stage: _stage, ...missingStage } = decision();

    expect(sellerV4DecisionSchema.safeParse(missingStage).success).toBe(false);
    expect(sellerV4DecisionSchema.safeParse(decision({ stage: "order_complete" })).success).toBe(true);
  });

  test("rejects_unknown_fields_at_the_decision_and_patch_levels", () => {
    const invalid = {
      ...decision(),
      unexpected: true,
      orderPatch: { ...decision().orderPatch, orderId: "not-allowed" },
    };

    expect(sellerV4DecisionSchema.safeParse(invalid).success).toBe(false);
  });
});

describe("SellerV4 operating rules", () => {
  test("clarifies_one_time_when_the_product_context_is_missing", () => {
    expect(sellerV4SystemPrompt()).toContain(
      "ask one clarification question about which product",
    );
    expect(realPlaybook).toContain(
      "Dacă nu există deloc produs, reclamă sau landing identificabil, întrebi o singură dată despre ce produs este vorba",
    );
  });

  test("uses_the_Meta_profile_name_for_courier_and_requests_full_name_only_for_post", () => {
    expect(sellerV4SystemPrompt()).toContain(
      "For courier delivery, profileName is the customer's name",
    );
    expect(realPlaybook).toContain(
      "La curier folosești numele profilului Meta și nu ceri numele clientului",
    );
  });
});

describe("SellerV4 deterministic decision guards", () => {
  test("rejects confirmation when the accepted total is absent from the conversation snapshot", () => {
    const input = Object.assign(sellerInput({
      salesState: salesState({ acceptedOfferTotal: 310 }),
      messages: [
        { role: "assistant" as const, text: `${primaryProduct.title}, 1 buc. în total 310 lei. Confirmați comanda?` },
        { role: "customer" as const, text: "Da, confirm comanda." },
      ],
    }), {
      offerSnapshot: {
        conversationId: "conversation-1",
        version: 1,
        productName: primaryProduct.title,
        productSkus: [primaryProduct.sku],
        offers: [{ sku: primaryProduct.sku, quantity: 1, productPrice: 260, deliveryPrice: 0, totalPrice: 260, deliveryIncluded: true }],
        bundles: [],
        currency: "MDL",
        sourceKind: "ad",
        sourceId: "ad-route:historic-260-v1",
        sourceMessageId: "referral-1",
        sourceObservedAt: new Date("2026-10-01T10:00:00.000Z"),
        changeReason: "verified_backfill",
        createdAt: new Date("2026-11-09T10:00:00.000Z"),
      },
    }) as SellerV4Input;

    const guarded = guardSellerV4Decision(input, decision({ action: "confirm_order" }));

    expect(guarded).toMatchObject({
      action: "handoff",
      handoffReason: "confirm_order_offer_snapshot_mismatch",
    });
  });

  test("keeps_a_reply_to_at_most_one_question", () => {
    const guarded = guardSellerV4Decision(
      sellerInput(),
      decision({ replyText: "Doriți o bucată? Sau preferați setul?" }),
    );

    expect(guarded.replyText).toBe("Doriți o bucată?");
  });

  test("does_not_confirm_an_order_with_missing_fields_even_after_yes", () => {
    const input = sellerInput({
      salesState: salesState({ phone: null, deliveryAddress: null }),
      messages: [
        { role: "assistant", text: `${primaryProduct.title}, 1 buc., 590 lei. Confirmați?` },
        { role: "customer", text: "Da." },
      ],
    });
    const guarded = guardSellerV4Decision(
      input,
      decision({ action: "confirm_order", replyText: "Comanda a fost înregistrată." }),
    );

    expect(guarded.action).toBe("handoff");
    expect(guarded.handoffReason).toBeTruthy();
    expect(guarded.replyText).not.toMatch(/înregistrat|оформлен/iu);
  });

  test("asks_for_confirmation_instead_of_accepting_a_model_claim_without_customer_confirmation", () => {
    const input = sellerInput({
      messages: [
        {
          role: "assistant",
          text: `${primaryProduct.title}, 1 buc., 590 lei. Confirmați comanda?`,
        },
        { role: "customer", text: "Mai am o întrebare despre produs." },
      ],
    });
    const guarded = guardSellerV4Decision(
      input,
      decision({ action: "confirm_order", replyText: "Comanda a fost înregistrată." }),
    );

    expect(guarded.action).toBe("reply");
    expect(guarded.replyText).toMatch(/\?$/u);
    expect(guarded.replyText).not.toMatch(/înregistrat|оформлен/iu);
  });

  test("accepts_confirm_order_only_after_a_summary_and_explicit_customer_confirmation", () => {
    const guarded = guardSellerV4Decision(
      sellerInput(),
      decision({
        action: "confirm_order",
        replyText: "Comanda a fost înregistrată.",
        orderPatch: { ...decision().orderPatch, confirmedByCustomer: true },
      }),
    );

    expect(guarded.action).toBe("confirm_order");
    expect(guarded.replyText).toBe("");
  });

  test("accepts_a_page_role_order_summary_before_a_customer_confirmation", () => {
    const input = sellerInput({
      messages: [
        {
          role: "pagina",
          text: `${primaryProduct.title}, 1 buc. în total 590 lei. Confirmați comanda?`,
        },
        { role: "customer", text: "Da, confirm comanda." },
      ],
    });
    const guarded = guardSellerV4Decision(
      input,
      decision({ action: "confirm_order" }),
    );

    expect(guarded.action).toBe("confirm_order");
  });

  test.each(["Да", "Ок"] as const)(
    "accepts_the_common_russian_confirmation_%s_after_a_summary",
    (confirmation) => {
    const input = sellerInput({
      messages: [
        {
          role: "assistant",
          text: `${primaryProduct.title}, 1 шт. всего 590 лей. Подтвердите заказ?`,
        },
        { role: "customer", text: confirmation },
      ],
    });
    const guarded = guardSellerV4Decision(
      input,
      decision({ action: "confirm_order" }),
    );

    expect(guarded.action).toBe("confirm_order");
    },
  );
});

describe("OpenAiSellerV4Client", () => {
  test("sends the exact conversation offer snapshot instead of the current catalog price", async () => {
    const requests: SellerV4ResponsesRequest[] = [];
    const input = Object.assign(sellerInput(), {
      offerSnapshot: {
        conversationId: "conversation-1",
        version: 1,
        productName: primaryProduct.title,
        productSkus: [primaryProduct.sku],
        offers: [{ sku: primaryProduct.sku, quantity: 1, productPrice: 260, deliveryPrice: 0, totalPrice: 260, deliveryIncluded: true }],
        bundles: [],
        currency: "MDL",
        sourceKind: "ad",
        sourceId: "ad-route:historic-260-v1",
        sourceMessageId: "referral-1",
        sourceObservedAt: new Date("2026-10-01T10:00:00.000Z"),
        changeReason: "verified_backfill",
        createdAt: new Date("2026-11-09T10:00:00.000Z"),
      },
    }) as SellerV4Input;
    const client = new OpenAiSellerV4Client("test-key", "gpt-6-luna", {
      client: responseClient(modelDecision(), requests),
    });

    await client.decideV4(input);

    const payload = JSON.parse(userMessageText(requests[0]!)) as {
      offerSnapshot?: { offers: Array<{ totalPrice: number }>; sourceId: string };
      allowedEvidenceSourceIds: string[];
    };
    expect(payload.offerSnapshot).toMatchObject({
      offers: [{ totalPrice: 260 }],
      sourceId: "ad-route:historic-260-v1",
    });
    expect(payload.allowedEvidenceSourceIds).toContain("ad-route:historic-260-v1");
  });

  test("makes_exactly_one_structured_parse_call_through_the_real_wrapper", async () => {
    const requests: SellerV4ResponsesRequest[] = [];
    const client = new OpenAiSellerV4Client("test-key", "gpt-6-luna", {
      client: responseClient(modelDecision(), requests),
    });

    const result = await client.decideV4(sellerInput());

    expect(requests).toHaveLength(1);
    expect(result.action).toBe("reply");
    expect(result.tokenUsage).toEqual({ inputTokens: 31, outputTokens: 7, totalTokens: 38 });
    expect(requests[0]).not.toHaveProperty("tools");
    expect(requests[0]).not.toHaveProperty("previous_response_id");
  });

  test("sends_the_real_playbook_and_at_most_five_candidates_without_the_full_catalog_under_32k", async () => {
    const requests: SellerV4ResponsesRequest[] = [];
    const longHistory = Array.from({ length: 12 }, (_, index) => ({
      role: index % 2 === 0 ? "assistant" as const : "customer" as const,
      text: `${index} ${"istoric recent ".repeat(140)}`,
    }));
    const oversizedContext = sellerInput({
      messages: longHistory,
      productContext: {
        primary: primaryProduct,
        candidates: catalogFixture
          .filter((product) => product.status === "active")
          .map(candidate),
        sourceId: primaryProduct.sourceId,
        confidence: 1,
      },
    });
    const inputWithCatalog = Object.assign(oversizedContext, {
      catalog: catalogFixture,
    }) as SellerV4Input;
    const client = new OpenAiSellerV4Client("test-key", "gpt-6-luna", {
      client: responseClient(modelDecision(), requests),
    });

    await client.decideV4(inputWithCatalog);

    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    const userMessage = request.input.find((message) => message.role === "user");
    expect(userMessage).toBeDefined();
    const userPayload = JSON.parse(userMessageText(request)) as {
      playbook: string;
      productContext: { candidates: unknown[] };
      messages: Array<{ text: string }>;
      catalog?: unknown;
    };
    expect(userPayload.playbook).toBe(realPlaybook);
    expect(userPayload.productContext.candidates).toHaveLength(5);
    expect(userPayload.messages).toHaveLength(12);
    expect(userPayload.messages.every((message) => message.text.length <= 1_200)).toBe(true);
    expect(userPayload.catalog).toBeUndefined();
    expect(JSON.stringify(request).length).toBeLessThanOrEqual(32_000);
  });

  test("sends_one_image_as_input_image_with_compact_json_in_one_parse_call", async () => {
    const imageUrl = "https://cdn.example/customer-photo.jpg";
    const requests: SellerV4ResponsesRequest[] = [];
    const input = sellerInput({
      attachmentContext: { kind: "image", imageUrl },
    });
    const inputWithCatalog = Object.assign(input, { catalog: catalogFixture }) as SellerV4Input;
    const client = new OpenAiSellerV4Client("test-key", "gpt-6-luna", {
      client: responseClient(modelDecision(), requests),
    });

    await client.decideV4(inputWithCatalog);

    expect(requests).toHaveLength(1);
    const userMessage = requests[0]!.input.find((message) => message.role === "user");
    expect(userMessage).toBeDefined();
    const blocks = userMessage!.content as unknown as Array<{
      type: string;
      text?: string;
      image_url?: string;
    }>;
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: "input_text" });
    expect(blocks[1]).toEqual({ type: "input_image", image_url: imageUrl });
    const userPayload = JSON.parse(blocks[0]!.text!) as {
      productContext: { candidates: unknown[] };
      attachmentContext: { kind: string };
      catalog?: unknown;
    };
    expect(userPayload.productContext.candidates).toHaveLength(5);
    expect(userPayload.attachmentContext).toEqual({ kind: "image" });
    expect(userPayload.catalog).toBeUndefined();
    expect(JSON.stringify(requests[0])).not.toContain(JSON.stringify(catalogFixture));
  });

  test("keeps_reaction_requests_text_only_without_an_image", async () => {
    const requests: SellerV4ResponsesRequest[] = [];
    const input = sellerInput({ attachmentContext: { kind: "reaction" } });
    const client = new OpenAiSellerV4Client("test-key", "gpt-6-luna", {
      client: responseClient(modelDecision(), requests),
    });

    await client.decideV4(input);

    expect(requests).toHaveLength(1);
    const userMessage = requests[0]!.input.find((message) => message.role === "user");
    expect(typeof userMessage!.content).toBe("string");
    expect(JSON.stringify(requests[0])).not.toContain("input_image");
    expect(JSON.stringify(requests[0])).not.toContain("cdn.example");
  });
});

describe("OpenAI V4 timeout (audit H-1, 2026-11-10)", () => {
  test("uses_a_finite_timeout_and_no_sdk_retries_by_default", () => {
    const client = new OpenAiSellerV4Client("test-key", "gpt-6-luna");
    const sdk = (client as unknown as { client: { timeout: number; maxRetries: number } }).client;
    expect(sdk.timeout).toBe(25_000);
    expect(sdk.maxRetries).toBe(0);
  });

  test("a_provider_that_never_answers_fails_fast_instead_of_blocking_the_worker", async () => {
    const { createServer } = await import("node:http");
    const server = createServer(() => { /* nu răspunde niciodată */ });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const client = new OpenAiSellerV4Client("test-key", "gpt-6-luna", {
        timeoutMs: 300,
        baseURL: `http://127.0.0.1:${port}/v1`,
      });
      const started = Date.now();
      await expect(client.decideV4(sellerInput())).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("V4 payload catalog offers (audit G-2, 2026-11-10)", () => {
  test("includes catalogOffers only without a snapshot", () => {
    const offers = [{ quantity: 1, price: 199, deliveryIncluded: false }];
    expect(buildSellerV4RequestPayload(sellerInput({ catalogOffers: offers })).catalogOffers).toEqual(offers);
    expect(buildSellerV4RequestPayload(sellerInput()).catalogOffers).toBeNull();
  });
});
