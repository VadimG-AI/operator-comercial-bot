import { SINGLE_UNIT_DELIVERY_FEE_LEI } from "./openAiClient.js";
import { evaluateSafety } from "./safetyRules.js";
import {
  asksGenericProductClarification,
  hasVerifiedCommercialContext,
} from "./commercialContext.js";
import type { SellerContext } from "./contextBuilder.js";
import type {
  DecisionValidationIssue,
  ModelDecision,
  SellerDecision,
} from "./types.js";

function issue(
  issues: DecisionValidationIssue[],
  code: string,
  detail: string,
): void {
  issues.push({ code, detail });
}

export function validateSellerDecision(
  decision: ModelDecision,
  context: SellerContext,
): SellerDecision | DecisionValidationIssue[] {
  const issues: DecisionValidationIssue[] = [];
  const expectedSafety = evaluateSafety(context.facts);
  const hasCommercialContext = hasVerifiedCommercialContext(context);

  if (decision.action !== "handoff" && !hasCommercialContext) {
    issue(issues, "unverified_commercial_context", "commercial_offer");
  }
  if (
    decision.action !== "handoff" &&
    hasCommercialContext &&
    asksGenericProductClarification(decision.replyText)
  ) {
    issue(issues, "redundant_product_clarification", "reply_text");
  }

  if (decision.language !== context.facts.language) {
    issue(issues, "wrong_language", `${decision.language}:${context.facts.language}`);
  }
  const questionCount = (decision.replyText.match(/\?/g) ?? []).length;
  if (questionCount > context.facts.maxQuestionsPerReply) {
    issue(issues, "too_many_questions", String(questionCount));
  }
  if (/reducere|discount|скидк/iu.test(decision.replyText)) {
    issue(issues, "disallowed_discount", "reply_text");
  }
  for (const sku of context.allowedSkus) {
    const escaped = sku.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "iu").test(decision.replyText)) {
      issue(issues, "internal_sku_exposed", sku);
    }
  }
  // Playbook 8 și 24: cuvinte interzise de proprietar.
  if (/fung|грибк|kakashow|elaimei|\bchina\b|китай/iu.test(decision.replyText)) {
    issue(issues, "playbook_forbidden_word", "reply_text");
  }
  if (/trateaz|vindec|diagnostic|doz[ăa]|лечит|вылеч|диагноз|дозиров/iu.test(decision.replyText)) {
    issue(issues, "medical_claim", "reply_text");
  }
  // Moneda se cere numai pentru prețurile scrise efectiv în text (confirmarea comenzii nu le repetă).
  const usesPrice = decision.factsUsed.some(
    (fact) =>
      fact.kind === "price" &&
      typeof fact.value === "number" &&
      new RegExp(`(?<!\\p{N})${fact.value}(?!\\p{N})`, "u").test(decision.replyText),
  );
  const includesCurrency = /(?<![\p{L}\p{N}])(?:lei|leu|mdl|лей|лея|леев)(?![\p{L}\p{N}])/iu.test(
    decision.replyText,
  );
  if (usesPrice && !includesCurrency) {
    issue(issues, "missing_price_currency", "reply_text");
  }
  if (
    decision.action === "collect_order_field" &&
    decision.missingOrderField === "customerName"
  ) {
    const requestsFullName = decision.language === "RU"
      ? /имя/iu.test(decision.replyText) && /фамили/iu.test(decision.replyText)
      : /nume/iu.test(decision.replyText) && /prenume/iu.test(decision.replyText);
    if (!requestsFullName) {
      issue(issues, "missing_full_name_request", "reply_text");
    }
  }
  if (context.handoffReason !== undefined && decision.action !== "handoff") {
    issue(issues, "required_handoff", context.handoffReason);
  }
  if (expectedSafety.action === "handoff" && decision.action !== "handoff") {
    issue(issues, "required_handoff", expectedSafety.handoffReason);
  }
  if (
    expectedSafety.action === "collect_order_field" &&
    decision.action === "collect_order_field" &&
    decision.missingOrderField !== expectedSafety.missingOrderField
  ) {
    issue(
      issues,
      "wrong_missing_order_field",
      String(decision.missingOrderField ?? "missing"),
    );
  }
  if (
    decision.action === "offer_upsell" &&
    (decision.upsellSku === undefined || !context.allowedSkus.includes(decision.upsellSku))
  ) {
    issue(issues, "unknown_sku", decision.upsellSku ?? "missing");
  }

  const priceList = context.priceList ?? [];
  const singleUnitFee = priceList.some((offer) => !offer.deliveryIncluded)
    ? SINGLE_UNIT_DELIVERY_FEE_LEI
    : undefined;
  for (const fact of decision.factsUsed) {
    if (!context.sourceIds.includes(fact.sourceId)) {
      issue(issues, "unknown_source", fact.sourceId);
    }
    if (fact.kind === "price") {
      const availableOffers = context.availableOffers ?? [];
      if (
        typeof fact.value !== "number" ||
        (context.selectedOffer?.price !== fact.value &&
          !availableOffers.some((offer) => offer.price === fact.value) &&
          !priceList.some((offer) => offer.price === fact.value) &&
          fact.value !== singleUnitFee)
      ) {
        issue(issues, "unsupported_price", String(fact.value));
      }
    }
    if (
      fact.kind === "sku" &&
      (typeof fact.value !== "string" || !context.allowedSkus.includes(fact.value))
    ) {
      issue(issues, "unknown_sku", String(fact.value));
    }
  }
  // The owner wants a price answer to show every bundle, never a single one.
  const mentionsPrice = (price: number) =>
    new RegExp(`(?<!\\p{N})${price}(?!\\p{N})`, "u").test(decision.replyText);
  // Lista completă se cere numai cât clientul n-a ales cantitatea; după alegere spunem doar totalul.
  if (
    decision.action !== "handoff" &&
    context.facts.knownOrder.quantity === undefined &&
    priceList.length > 1 &&
    priceList.some((offer) => mentionsPrice(offer.price))
  ) {
    const missing = priceList.filter((offer) => !mentionsPrice(offer.price));
    if (missing.length > 0) {
      issue(
        issues,
        "incomplete_price_list",
        missing.map((offer) => `${offer.quantity}:${offer.price}`).join(","),
      );
    }
  }
  if (issues.length > 0) return issues;

  return {
    ...decision,
    sendable: decision.action !== "handoff",
    validationIssues: [],
    attempts: 1,
    promptVersion: "unrecorded",
    modelName: "unrecorded",
    sourceIds: [...context.sourceIds],
    validatorResult: "accepted",
  };
}
