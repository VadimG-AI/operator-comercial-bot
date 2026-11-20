import { describe, expect, test } from "vitest";

import { loadRuntimeKnowledge } from "../../src/ai/runtimeKnowledge.js";
import {
  buildCatalog,
  buildProductKnowledgeSources,
  decideSellerV3,
  hardHandoffReason,
  sellerV3Knowledge,
  sellerV3Request,
  sellerV3SystemPrompt,
  toSellerDecision,
  validateSellerV3,
  type SellerV3Client,
  type SellerV3Decision,
  type SellerV3Input,
} from "../../src/ai/sellerV3.js";

const knowledge = loadRuntimeKnowledge(process.cwd());
const catalog = buildCatalog(knowledge);
const TEST_PRODUCT_SOURCE_ID = "product:dragon-blood-test";
const TEST_PRODUCT_DESCRIPTION = "Crema Dragon Blood hidratează pielea. Conține aloe vera.";
const TEST_PRODUCT_QUOTE = "Crema Dragon Blood hidratează pielea.";
const input = {
  messages: [{ role: "client", text: "Doresc o cremă Dragon Blood" }],
  playbook: "Cere cantitatea dorită și răspunde politicos.",
  catalog: [{
    sku: "SD80939",
    title: "Crema Dragon Blood",
    offers: [
      { quantity: 1, price: 289, deliveryIncluded: false },
      { quantity: 2, price: 470, deliveryIncluded: true },
      { quantity: 3, price: 630, deliveryIncluded: true },
    ],
    sourceId: "Price!B4:D4",
    descriptionSourceId: TEST_PRODUCT_SOURCE_ID,
    description: TEST_PRODUCT_DESCRIPTION,
  }],
  knowledgeSources: [{ sourceId: TEST_PRODUCT_SOURCE_ID, text: TEST_PRODUCT_DESCRIPTION }],
} as unknown as SellerV3Input;

function decision(overrides: Partial<SellerV3Decision> = {}): SellerV3Decision {
  return {
    understanding: { productSku: "SD80939", quantity: null, stage: "first_question", customerAlreadyGave: [] },
    action: "reply",
    handoffReason: null,
    language: "RO",
    replyText:
      "Crema Dragon Blood hidratează pielea.\nPrețul este:\n1 buc – 289 lei + livrare 40 lei\n2 buc – 470 lei + LIVRARE GRATUITĂ\n3 buc – 630 lei + LIVRARE GRATUITĂ\nDoriți să plasați comanda sau mai aveți nevoie de detalii?",
    pricesUsed: [289, 40, 470, 630],
    knowledgeQuotes: [{ sourceId: TEST_PRODUCT_SOURCE_ID, quote: TEST_PRODUCT_QUOTE }],
    tokenUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    ...overrides,
  } as SellerV3Decision;
}

describe("seller v3 checks facts, not wording", () => {
  test("requires_explicit_offer_acceptance_before_order_complete", () => {
    expect(sellerV3SystemPrompt()).toMatch(/order_complete.*acceptat explicit/iu);
  });

  test("maps_valid_order_complete_to_non_sendable_confirm_order", () => {
    const orderComplete = decision({
      understanding: {
        productSku: "SD80939",
        quantity: 3,
        stage: "order_complete",
        customerAlreadyGave: ["name", "phone", "address", "quantity"],
      },
      action: "none",
      replyText: "",
      pricesUsed: [],
      knowledgeQuotes: [],
    });

    expect(
      toSellerDecision(
        { decision: orderComplete, issues: [], attempts: 1 },
        input,
        "m",
        "v",
      ),
    ).toMatchObject({ action: "confirm_order", sendable: false });
  });

  test("passes an unmapped Meta ad title to the agent as a catalog search hint", () => {
    const request = sellerV3Request({
      ...input,
      adSearchHint: "cusion vipbac 05.11 foto 2",
    } as SellerV3Input & { adSearchHint: string });

    expect(request).toMatchObject({ adSearchHint: "cusion vipbac 05.11 foto 2" });
  });

  test("uses the landing offer as an approved source for an unmapped ad", () => {
    const landingInput = {
      ...input,
      adSearchHint: "cusion vipbac 05.11 foto 2",
      adPage: {
        url: "https://skinlook-cushion-vipabc.vercel.app/",
        title: "Fond de ten Air Cushion VIPABC",
        text: "Fond de ten Air Cushion VIPABC. 1 buc 175 lei + livrare 40 lei = 215 lei. 2 buc 270 lei cu livrare gratuită.",
        prices: [40, 175, 215, 270],
        sourceId: "landing:skinlook-cushion-vipabc.vercel.app/",
      },
    } as SellerV3Input;
    const request = sellerV3Request(landingInput);
    const reply = decision({
      understanding: { productSku: null, quantity: null, stage: "first_question", customerAlreadyGave: [] },
      replyText: "Produsul din reclamă este 175 lei, iar 2 bucăți sunt 270 lei cu livrare gratuită. Câte bucăți doriți?",
      pricesUsed: [175, 270],
      knowledgeQuotes: [],
    });

    expect(request).toMatchObject({ adPage: { title: "Fond de ten Air Cushion VIPABC" } });
    expect(sellerV3SystemPrompt()).toContain("landingului reclamei are prioritate");
    expect(sellerV3SystemPrompt()).toContain("păstrează productSku=null");
    expect(validateSellerV3(reply, landingInput)).toEqual([]);
    expect(toSellerDecision({ decision: reply, issues: [], attempts: 1 }, landingInput, "m", "v").factsUsed)
      .toEqual(expect.arrayContaining([
        { sourceId: "landing:skinlook-cushion-vipabc.vercel.app/", kind: "price", value: 175 },
      ]));
  });

  test("marks a Facebook comment so the model replies only to commercial intent", () => {
    const request = sellerV3Request({ ...input, commentEntry: true } as SellerV3Input);

    expect(request).toMatchObject({ commentEntry: true });
    expect(sellerV3SystemPrompt()).toContain("Când commentEntry=true");
    expect(sellerV3SystemPrompt()).toContain("action=none");
  });

  test("answers general ordering and delivery questions without requiring an exact product", () => {
    expect(sellerV3SystemPrompt()).toContain(
      "Nu preda operatorului doar fiindcă produsul exact nu este încă stabilit",
    );
  });

  test("does not ask the customer to repeat the product already established by the ad", () => {
    expect(sellerV3SystemPrompt()).toContain(
      "Nu cere clientului să repete ce produs dorește când există adSearchHint",
    );
  });

  test("the catalog carries every active product with its Price sheet offers and no forbidden words", () => {
    const dragon = catalog.find((line) => line.sku === "SD80939");
    expect(dragon?.offers.map((offer) => offer.price)).toEqual([289, 470, 630]);
    expect(catalog.some((line) => /fung/iu.test(line.title))).toBe(false);
    expect(catalog.length).toBeGreaterThan(100);
  });

  test("accepts a correct answer for the product the client named", () => {
    expect(validateSellerV3(decision(), input)).toEqual([]);
  });

  test("rejects a price that is not in the sheet for that product", () => {
    const codes = validateSellerV3(decision({ replyText: "1 buc – 249 lei", pricesUsed: [249] }), input).map(
      (issue) => issue.code,
    );
    expect(codes).toContain("unsupported_price");
  });

  test("accepts the single-unit total with delivery (289 + 40 = 329 lei)", () => {
    expect(validateSellerV3(decision({ replyText: "1 bucată – total 329 lei. Vă rog numărul de telefon.", pricesUsed: [329] }), input)).toEqual([]);
  });

  test("rejects forbidden words, internal codes and two questions", () => {
    const codes = validateSellerV3(
      decision({ replyText: "Crema antifungică SD80939 costă 289 lei? Doriți?", pricesUsed: [289] }),
      input,
    ).map((issue) => issue.code);
    expect(codes).toEqual(expect.arrayContaining(["playbook_forbidden_word", "internal_sku_exposed", "too_many_questions"]));
  });

  test("a complaint must be handed off whatever the model says", () => {
    expect(hardHandoffReason("Am primit crema și vreau banii înapoi")).toBe("complaint");
    expect(hardHandoffReason("Cât costă crema pentru dureri?")).toBeUndefined();
    const codes = validateSellerV3(decision(), { ...input, mustHandOff: "complaint" }).map((issue) => issue.code);
    expect(codes).toContain("required_handoff");
  });

  test("a second wrong answer becomes an operator handoff that is never sent", async () => {
    const wrong: SellerV3Client = { decideV3: async () => decision({ replyText: "Costă 199 lei", pricesUsed: [199] }) };
    const result = await decideSellerV3(wrong, input);
    const mapped = toSellerDecision(result, input, "m", "v");
    expect(result.attempts).toBe(2);
    expect(mapped).toMatchObject({ action: "handoff", sendable: false, validatorResult: "rejected" });
  });

  test("the retry tells the model exactly what was wrong", async () => {
    const seen: SellerV3Input[] = [];
    const client: SellerV3Client = {
      decideV3: async (request) => {
        seen.push(request);
        return seen.length === 1 ? decision({ replyText: "Costă 199 lei", pricesUsed: [199] }) : decision();
      },
    };
    const result = await decideSellerV3(client, input);
    expect(seen[1]?.previousIssues?.map((issue) => issue.code)).toContain("unsupported_price");
    expect(toSellerDecision(result, input, "m", "v")).toMatchObject({ action: "reply", sendable: true, validatorResult: "accepted_after_regeneration" });
  });

  test("regenerates a premature order_complete and asks naturally for missing order data", async () => {
    const seen: SellerV3Input[] = [];
    const premature = decision({
      understanding: {
        productSku: "SD80939",
        quantity: null,
        stage: "order_complete",
        customerAlreadyGave: ["phone"],
      },
      action: "none",
      replyText: "",
      pricesUsed: [],
      knowledgeQuotes: [],
    });
    const corrected = decision({
      understanding: {
        productSku: "SD80939",
        quantity: null,
        stage: "collecting_order_data",
        customerAlreadyGave: ["phone"],
      },
      action: "reply",
      replyText: "Pentru câte bucăți doriți să plasăm comanda?",
      pricesUsed: [],
      knowledgeQuotes: [],
    });
    const client: SellerV3Client = {
      decideV3: async (request) => {
        seen.push(request);
        return seen.length === 1 ? premature : corrected;
      },
    };

    const result = await decideSellerV3(client, input);

    expect(seen).toHaveLength(2);
    expect(seen[1]?.previousIssues).toContainEqual({
      code: "order_complete_missing_fields",
      detail: "name,address,quantity",
    });
    expect(toSellerDecision(result, input, "m", "v")).toMatchObject({
      action: "reply",
      sendable: true,
      validatorResult: "accepted_after_regeneration",
    });
  });

  test("does_not_require_the_customer_to_repeat_their_name_for_local_delivery_when_Meta_has_it", () => {
    const localInput = {
      ...input,
      customerProfileName: "Vera Cernegal",
      messages: [
        { role: "client", text: "Da, o bucată. Telefon 060000000. Adresa Chișinău, Decebal 10." },
      ],
    } as SellerV3Input;
    const orderComplete = decision({
      understanding: {
        productSku: "SD80939",
        quantity: 1,
        stage: "order_complete",
        customerAlreadyGave: ["phone", "address", "quantity"],
      },
      action: "none",
      replyText: "",
      pricesUsed: [],
      knowledgeQuotes: [],
    });

    expect(validateSellerV3(orderComplete, localInput)).toEqual([]);
    expect(sellerV3SystemPrompt()).toMatch(/Transnistria.*num.*prenume/isu);
    expect(sellerV3SystemPrompt()).toMatch(/profil.*Facebook.*Instagram/isu);
  });

  test("still_requires_a_customer_provided_full_name_for_postal_delivery", () => {
    const postInput = {
      ...input,
      customerProfileName: "Vera Cernegal",
      messages: [
        { role: "client", text: "Vreau livrare prin poștă. Telefon 060000000, adresa Costești, Ialoveni." },
      ],
    } as SellerV3Input;
    const orderComplete = decision({
      understanding: {
        productSku: "SD80939",
        quantity: 1,
        stage: "order_complete",
        customerAlreadyGave: ["phone", "address", "quantity"],
      },
      action: "none",
      replyText: "",
      pricesUsed: [],
      knowledgeQuotes: [],
    });

    expect(validateSellerV3(orderComplete, postInput)).toContainEqual({
      code: "order_complete_missing_fields",
      detail: "name",
    });
  });

  test("does_not_close_the_order_while_a_direct_customer_question_is_still_unanswered", async () => {
    const seen: SellerV3Input[] = [];
    const questionInput = {
      ...input,
      messages: [
        { role: "pagina", text: "Подтверждаете заказ двух кремов за 470 лей?" },
        { role: "client", text: "Чье производство" },
        { role: "client", text: "Да" },
      ],
    } as SellerV3Input;
    const premature = decision({
      understanding: {
        productSku: "SD80939",
        quantity: 2,
        stage: "order_complete",
        customerAlreadyGave: ["name", "phone", "address", "quantity"],
      },
      action: "none",
      replyText: "",
      pricesUsed: [],
      knowledgeQuotes: [],
    });
    const corrected = decision({
      understanding: {
        productSku: "SD80939",
        quantity: 2,
        stage: "collecting_order_data",
        customerAlreadyGave: ["name", "phone", "address", "quantity"],
      },
      action: "reply",
      language: "RU",
      replyText: "Производитель — Корея. Вы уже выбрали две штуки.",
      pricesUsed: [],
      knowledgeQuotes: [],
    });
    const client: SellerV3Client = {
      decideV3: async (request) => {
        seen.push(request);
        return seen.length === 1 ? premature : corrected;
      },
    };

    const result = await decideSellerV3(client, questionInput);

    expect(seen[1]?.previousIssues).toContainEqual({
      code: "unanswered_customer_question",
      detail: "answer_before_advancing",
    });
    expect(result.decision.replyText).toContain("Корея");
    expect(result.attempts).toBe(2);
  });

  test("accepts an exact quote from the named product source", () => {
    expect(validateSellerV3(decision(), input)).toEqual([]);
  });

  test("accepts a quote whose only difference is whitespace runs", () => {
    const result = validateSellerV3(decision({
      knowledgeQuotes: [{
        sourceId: TEST_PRODUCT_SOURCE_ID,
        quote: "Crema Dragon Blood   hidratează\n\n pielea.",
      }],
    }), input);
    expect(result).toEqual([]);
  });

  test("rejects a changed factual word with knowledge_evidence_invalid", () => {
    const result = validateSellerV3(decision({
      knowledgeQuotes: [{
        sourceId: TEST_PRODUCT_SOURCE_ID,
        quote: "Crema Dragon Blood protejează pielea.",
      }],
    }), input);
    expect(result).toContainEqual({ code: "knowledge_evidence_invalid", detail: "quote_not_found" });
  });

  test("does not fold case or Romanian diacritics when matching quotes", () => {
    for (const quote of [
      "Crema Dragon Blood HIDRATEAZĂ pielea.",
      "Crema Dragon Blood hidrateaza pielea.",
    ]) {
      expect(validateSellerV3(decision({
        knowledgeQuotes: [{ sourceId: TEST_PRODUCT_SOURCE_ID, quote }],
      }), input)).toContainEqual({
        code: "knowledge_evidence_invalid",
        detail: "quote_not_found",
      });
    }
  });

  test("accepts verbatim sentences from one source joined without the sentence between them", () => {
    const sourceId = "Price!B108:C108";
    const text = "Aparat cu vacuum pentru masaj anticelulitic.\nAjută la netezirea pielii.\nIdeal pentru utilizare acasă.";
    const vacuumInput = { ...input, knowledgeSources: [{ sourceId, text }] } as SellerV3Input;
    const joined = validateSellerV3(decision({
      knowledgeQuotes: [{ sourceId, quote: "Aparat cu vacuum pentru masaj anticelulitic. Ideal pentru utilizare acasă." }],
    }), vacuumInput);
    const oneChanged = validateSellerV3(decision({
      knowledgeQuotes: [{ sourceId, quote: "Aparat cu vacuum pentru masaj anticelulitic. Ideal pentru utilizare la salon." }],
    }), vacuumInput);
    expect(joined).not.toContainEqual({ code: "knowledge_evidence_invalid", detail: "quote_not_found" });
    expect(oneChanged).toContainEqual({ code: "knowledge_evidence_invalid", detail: "quote_not_found" });
  });

  test("accepts the owner's fixed vacuum massager reply from the approved ad offer", () => {
    const route = knowledge.adRoutes.find((candidate) => candidate.adId === "120251243594390361")!;
    const vacuumInput = {
      messages: [{ role: "client", text: "Care este prețul?" }],
      playbook: knowledge.playbook ?? "",
      catalog,
      knowledgeSources: buildProductKnowledgeSources(knowledge),
      adProduct: { productName: route.productName, skus: route.allowedSkus, shades: route.shades, offers: route.offers, extraPrices: route.extraPrices, bundles: route.bundles, sourceId: route.sourceId },
    } as unknown as SellerV3Input;
    const replyText =
      "Dispozitivul vacum ajută la stimularea circulației și reducerea aspectului de celulită, iar pentru rezultate mai bune se folosește împreună cu o loțiune de corp.\nPreț:\n• Dispozitiv – 590 lei + LIVRARE GRATUITĂ\n• Loțiune – 180 lei\n• Set complet – 690 lei\nDoriți doar aparatul sau setul complet?";
    expect(knowledge.playbook).toContain(replyText);
    expect(validateSellerV3(decision({
      understanding: { productSku: "10139602", quantity: null, stage: "first_question", customerAlreadyGave: [] },
      replyText,
      pricesUsed: [590, 180, 690],
      knowledgeQuotes: [{ sourceId: "Price!B108:C108", quote: "Ajută la netezirea pielii, stimularea circulației și reducerea aspectului de celulită." }],
    }), vacuumInput)).toEqual([]);
    expect(validateSellerV3(decision({
      understanding: { productSku: "10139602", quantity: null, stage: "first_question", customerAlreadyGave: [] },
      replyText: replyText.replace("180 lei", "200 lei"),
      pricesUsed: [590, 200, 690],
      knowledgeQuotes: [{ sourceId: "Price!B108:C108", quote: "Ajută la netezirea pielii, stimularea circulației și reducerea aspectului de celulită." }],
    }), vacuumInput)).toContainEqual({ code: "unsupported_price", detail: "200" });
  });

  test("rejects a real quote attributed to the wrong source ID", () => {
    const result = validateSellerV3(decision({
      knowledgeQuotes: [{ sourceId: "seller-playbook-v2", quote: TEST_PRODUCT_QUOTE }],
    }), input);
    expect(result).toContainEqual({ code: "knowledge_evidence_invalid", detail: "quote_not_found" });
  });

  test("rejects unknown source IDs and empty quotes", () => {
    const unknown = validateSellerV3(decision({
      knowledgeQuotes: [{ sourceId: "unknown-source", quote: TEST_PRODUCT_QUOTE }],
    }), input);
    const empty = validateSellerV3(decision({
      knowledgeQuotes: [{ sourceId: TEST_PRODUCT_SOURCE_ID, quote: " \n  " }],
    }), input);
    expect(unknown).toContainEqual({ code: "knowledge_evidence_invalid", detail: "source_not_allowed" });
    expect(empty).toContainEqual({ code: "knowledge_evidence_invalid", detail: "empty_quote" });
  });

  test("requires evidence for a product-effect claim even without a quote", () => {
    const result = validateSellerV3(decision({ knowledgeQuotes: [] }), input);
    expect(result).toContainEqual({ code: "knowledge_evidence_invalid", detail: "evidence_required" });
  });

  test("requires evidence for product_question with a selected product", () => {
    const result = validateSellerV3(decision({
      understanding: { ...decision().understanding, stage: "product_question" },
      replyText: "Vă ofer detalii. Doriți să continuați?",
      knowledgeQuotes: [],
    }), input);
    expect(result).toContainEqual({ code: "knowledge_evidence_invalid", detail: "evidence_required" });
  });

  test("detects a Russian yes/no answer to a product-fact question", () => {
    const result = validateSellerV3(decision({
      language: "RU",
      replyText: "Да.",
      pricesUsed: [],
      knowledgeQuotes: [],
    }), {
      ...input,
      messages: [{ role: "client", text: "Подходит ли этот крем для сухой кожи?" }],
    });
    expect(result).toContainEqual({ code: "knowledge_evidence_invalid", detail: "evidence_required" });
  });

  test.each([
    ["reduce wrinkles RO", "Crema reduce ridurile."],
    ["feeds skin RU", "Крем питает кожу."],
    ["origin RO", "Este fabricată în Italia."],
    ["origin RU", "Произведён в Италии."],
    ["quantity RO", "Are 50 g."],
    ["quantity RU", "Объем 50 мл."],
    ["usage RO", "Masați dimineața și seara."],
  ])("requires evidence for ordinary product properties (%s)", (_caseName, replyText) => {
    const result = validateSellerV3(decision({ replyText, pricesUsed: [], knowledgeQuotes: [] }), input);
    expect(result).toContainEqual({ code: "knowledge_evidence_invalid", detail: "evidence_required" });
  });

  test.each([
    ["hydration RU", "Крем увлажняет кожу."],
    ["suitability RU", "Подходит чувствительной коже."],
    ["suitability RO skin type", "Este adecvat tenului sensibil."],
    ["suitability RO bare adjective", "Este potrivită."],
  ])("requires evidence for hydration and suitability without product_question stage (%s)", (_caseName, replyText) => {
    const result = validateSellerV3(decision({
      understanding: { ...decision().understanding, stage: "first_question" },
      replyText,
      pricesUsed: [],
      knowledgeQuotes: [],
    }), input);
    expect(result).toContainEqual({ code: "knowledge_evidence_invalid", detail: "evidence_required" });
  });

  test.each([
    ["Ce conține crema?", "Aloe vera."],
    ["Откуда этот крем?", "Корея."],
  ])("requires evidence for a direct factual answer regardless of stage (%s)", (question, replyText) => {
    const result = validateSellerV3(decision({
      understanding: { ...decision().understanding, stage: "general_question" },
      replyText,
      pricesUsed: [],
      knowledgeQuotes: [],
    }), {
      ...input,
      messages: [{ role: "client", text: question }],
    });
    expect(result).toContainEqual({ code: "knowledge_evidence_invalid", detail: "evidence_required" });
  });

  test.each([
    ["Ce conține crema?", "Vă răspund pe baza informațiilor aprobate."],
    ["Откуда этот крем?", "Отвечаю по утверждённой информации."],
  ])("does not require evidence for pure guidance that does not answer a fact question (%s)", (question, replyText) => {
    const result = validateSellerV3(decision({
      understanding: { ...decision().understanding, stage: "general_question" },
      replyText,
      pricesUsed: [],
      knowledgeQuotes: [],
    }), {
      ...input,
      messages: [{ role: "client", text: question }],
    });
    expect(result.filter((issue) => issue.code === "knowledge_evidence_invalid")).toEqual([]);
  });

  test.each([
    ["Ce conține crema?", "Doriți să vă ajut cu mai multe detalii?"],
    ["Откуда этот крем?", "Могу рассказать подробнее?"],
  ])("allows conversational detail offers after a fact question (%s)", (question, replyText) => {
    const result = validateSellerV3(decision({
      understanding: { ...decision().understanding, stage: "first_question" },
      replyText,
      pricesUsed: [],
      knowledgeQuotes: [],
    }), {
      ...input,
      messages: [{ role: "client", text: question }],
    });
    expect(result.filter((issue) => issue.code === "knowledge_evidence_invalid")).toEqual([]);
  });

  test("does not require evidence for the approved playbook variant question", () => {
    const result = validateSellerV3(decision({
      replyText: "Ce variantă vă potrivește?",
      pricesUsed: [],
      knowledgeQuotes: [],
    }), input);
    expect(result.filter((issue) => issue.code === "knowledge_evidence_invalid")).toEqual([]);
  });

  test.each([
    "Doriți să comandăm acest produs?",
    "Ce produs doriți?",
  ])("does not treat generic product wording as a property claim: %s", (replyText) => {
    const result = validateSellerV3(decision({
      replyText,
      pricesUsed: [],
      knowledgeQuotes: [],
    }), input);
    expect(result.filter((issue) => issue.code === "knowledge_evidence_invalid")).toEqual([]);
  });

  test("allows a valid price sentence that mentions the generic word product", () => {
    const pricedInput: SellerV3Input = {
      ...input,
      catalog: input.catalog.map((line) => ({
        ...line,
        offers: [...line.offers, { quantity: 4, price: 100, deliveryIncluded: true }],
      })),
    };
    expect(validateSellerV3(decision({
      replyText: "Produsul costă 100 lei.",
      pricesUsed: [100],
      knowledgeQuotes: [],
    }), pricedInput)).toEqual([]);
  });

  test.each([
    `sourceId=${TEST_PRODUCT_SOURCE_ID}`,
    `knowledgeQuotes: { sourceId: ${TEST_PRODUCT_SOURCE_ID} }`,
    `ID-ul sursei este ${TEST_PRODUCT_SOURCE_ID}`,
  ])("rejects evidence metadata in replyText: %s", (replyText) => {
    const result = validateSellerV3(decision({ replyText }), input);
    expect(result).toContainEqual({
      code: "knowledge_evidence_invalid",
      detail: "evidence_metadata_in_reply_text",
    });
  });

  test("accepts a factual product sentence repeated as a valid quote", () => {
    expect(validateSellerV3(decision({
      replyText: TEST_PRODUCT_QUOTE,
      pricesUsed: [],
      knowledgeQuotes: [{ sourceId: TEST_PRODUCT_SOURCE_ID, quote: TEST_PRODUCT_QUOTE }],
    }), input)).toEqual([]);
  });

  test("retries evidence metadata once and maps a second leak to non-sendable validator_failed", async () => {
    const seen: SellerV3Input[] = [];
    const client: SellerV3Client = {
      decideV3: async (request) => {
        seen.push(request);
        return decision({ replyText: `sourceId=${TEST_PRODUCT_SOURCE_ID}` });
      },
    };
    const result = await decideSellerV3(client, input);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.previousIssues).toContainEqual({
      code: "knowledge_evidence_invalid",
      detail: "evidence_metadata_in_reply_text",
    });
    expect(toSellerDecision(result, input, "m", "v")).toMatchObject({
      action: "handoff",
      sendable: false,
      handoffReason: "validator_failed",
      validationIssues: expect.arrayContaining([
        expect.objectContaining({ code: "knowledge_evidence_invalid" }),
      ]),
    });
  });

  test("makes active no-offer product descriptions available as evidence without adding them to the catalog", () => {
    const activeProducts = knowledge.products.filter((product) => product.status === "active");
    const productSources = buildProductKnowledgeSources(knowledge);
    expect(productSources).toHaveLength(activeProducts.length);

    const noOfferProduct = activeProducts.find((product) =>
      product.description?.trim() && !catalog.some((line) => line.sku === product.sku),
    );
    expect(noOfferProduct).toBeDefined();
    if (noOfferProduct === undefined) return;
    expect(catalog.some((line) => line.sku === noOfferProduct.sku)).toBe(false);
    const source = productSources.find((entry) =>
      entry.sourceId === noOfferProduct.sourceId && entry.text === noOfferProduct.description,
    );
    expect(source).toBeDefined();
    if (source === undefined) return;

    const allSourcesInput = { ...input, knowledgeSources: productSources } as SellerV3Input;
    expect(validateSellerV3(decision({
      understanding: { ...decision().understanding, productSku: null },
      replyText: "Bună ziua.",
      pricesUsed: [],
      knowledgeQuotes: [{ sourceId: source.sourceId, quote: source.text.slice(0, 40) }],
    }), allSourcesInput).filter((issue) => issue.code === "knowledge_evidence_invalid")).toEqual([]);
    expect(sellerV3Knowledge(
      allSourcesInput.playbook,
      allSourcesInput.catalog,
      undefined,
      allSourcesInput.knowledgeSources,
    )).toContain(`sourceId=${source.sourceId}`);
  });

  test("allows pure conversational guidance without a product fact or quote", () => {
    const result = validateSellerV3(decision({
      understanding: { ...decision().understanding, productSku: null },
      replyText: "Cu ce vă pot ajuta?",
      pricesUsed: [],
      knowledgeQuotes: [],
    }), input);
    expect(result).toEqual([]);
  });

  test("keeps price-only, transactional, and field-collection replies quote-free", () => {
    for (const replyText of [
      "Prețul este 289 lei + livrare 40 lei.",
      "Comanda dvs. a fost înregistrată.",
      "Câte bucăți doriți?",
    ]) {
      const result = validateSellerV3(decision({ replyText, pricesUsed: replyText.includes("lei") ? [289, 40] : [], knowledgeQuotes: [] }), input);
      expect(result.filter((issue) => issue.code === "knowledge_evidence_invalid")).toEqual([]);
    }
    expect(validateSellerV3(decision({ replyText: "Prețul este 199 lei.", pricesUsed: [199], knowledgeQuotes: [] }), input)
      .map((issue) => issue.code)).toContain("unsupported_price");
  });

  test("passes an evidence issue into the single retry and accepts corrected evidence", async () => {
    const seen: SellerV3Input[] = [];
    const client: SellerV3Client = {
      decideV3: async (request) => {
        seen.push(request);
        return seen.length === 1
          ? decision({ knowledgeQuotes: [{ sourceId: TEST_PRODUCT_SOURCE_ID, quote: "Crema Dragon Blood protejează pielea." }] })
          : decision();
      },
    };
    const result = await decideSellerV3(client, input);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.previousIssues).toContainEqual({ code: "knowledge_evidence_invalid", detail: "quote_not_found" });
    expect(toSellerDecision(result, input, "m", "v")).toMatchObject({
      action: "reply",
      sendable: true,
      validatorResult: "accepted_after_regeneration",
    });
  });

  test("maps two invalid evidence results to a non-sendable validator_failed handoff", async () => {
    const client: SellerV3Client = {
      decideV3: async () => decision({ knowledgeQuotes: [] }),
    };
    const result = await decideSellerV3(client, input);
    const mapped = toSellerDecision(result, input, "m", "v");
    expect(result.attempts).toBe(2);
    expect(mapped).toMatchObject({
      action: "handoff",
      sendable: false,
      handoffReason: "validator_failed",
      validationIssues: expect.arrayContaining([
        { code: "knowledge_evidence_invalid", detail: "evidence_required" },
      ]),
    });
  });

  test("labels exact source IDs in developer knowledge and keeps evidence metadata out of replyText", () => {
    const developerKnowledge = sellerV3Knowledge(input.playbook, input.catalog);
    expect(developerKnowledge).toContain("sourceId=seller-playbook-v2");
    expect(developerKnowledge).toContain(`sourceId=${TEST_PRODUCT_SOURCE_ID}`);
    expect(developerKnowledge).toContain(TEST_PRODUCT_DESCRIPTION);
    expect(sellerV3SystemPrompt()).toMatch(/knowledgeQuotes|citate/i);
    const mapped = toSellerDecision({ decision: decision(), issues: [], attempts: 1 }, input, "m", "v");
    expect(mapped.replyText).toBe(decision().replyText);
    expect(mapped.replyText).not.toContain(TEST_PRODUCT_SOURCE_ID);
  });

  test("deduplicates identical source IDs and fails closed for conflicting source text", () => {
    const duplicateInput = {
      ...input,
      catalog: [
        ...input.catalog,
        { ...input.catalog[0]! },
      ],
    } as SellerV3Input;
    const duplicateKnowledge = sellerV3Knowledge(duplicateInput.playbook, duplicateInput.catalog);
    expect(duplicateKnowledge.match(new RegExp(`sourceId=${TEST_PRODUCT_SOURCE_ID}`, "gu"))).toHaveLength(1);

    const conflictingInput = {
      ...input,
      catalog: [
        ...input.catalog,
        { ...input.catalog[0]!, description: "Altă descriere aprobată pentru același produs." },
      ],
      knowledgeSources: [
        { sourceId: TEST_PRODUCT_SOURCE_ID, text: TEST_PRODUCT_DESCRIPTION },
        { sourceId: TEST_PRODUCT_SOURCE_ID, text: "Altă descriere aprobată pentru același produs." },
      ],
    } as SellerV3Input;
    const conflictingKnowledge = sellerV3Knowledge(conflictingInput.playbook, conflictingInput.catalog);
    expect(conflictingKnowledge).not.toContain(`sourceId=${TEST_PRODUCT_SOURCE_ID}`);
    expect(conflictingKnowledge).not.toContain("Altă descriere aprobată pentru același produs.");
    expect(validateSellerV3(decision(), conflictingInput)).toContainEqual({
      code: "knowledge_evidence_invalid",
      detail: "source_conflict",
    });
  });

  test("addresses ad-route descriptions under the supplied route source ID", () => {
    const adInput = {
      ...input,
      adProduct: {
        productName: "Crema din reclamă",
        skus: ["SD80939"],
        shades: {},
        offers: [],
        description: "Crema din reclamă este potrivită pentru utilizare zilnică.",
        sourceId: "ad-route:test-123",
      },
    } as SellerV3Input;
    const knowledgeText = sellerV3Knowledge(adInput.playbook, adInput.catalog, adInput.adProduct);
    expect(knowledgeText).toContain("sourceId=ad-route:test-123");
    expect(knowledgeText).toContain(adInput.adProduct!.description);
    expect(sellerV3Request(adInput).adProduct).not.toHaveProperty("description");
    expect(validateSellerV3(decision({
      knowledgeQuotes: [{
        sourceId: "ad-route:test-123",
        quote: "potrivită pentru utilizare zilnică.",
      }],
    }), adInput)).toEqual([]);
  });
});
