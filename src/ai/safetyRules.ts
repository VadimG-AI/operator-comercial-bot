import type { ConversationFacts, OrderField } from "./conversationState.js";

export type SafetyAction =
  | "reply"
  | "collect_order_field"
  | "offer_upsell"
  | "confirm_order"
  | "handoff";

export type SafetyDecision =
  | { action: "reply" }
  | {
      action: "collect_order_field";
      missingOrderField: OrderField;
      maxQuestions: 1;
    }
  | { action: "offer_upsell"; maxQuestions: 1 }
  | { action: "confirm_order" }
  | {
      action: "handoff";
      handoffReason:
        | "contradictory_source"
        | "medical"
        | "complaint"
        | "change_order"
        | "human_request"
        | "unverified_origin"
        | "logistics"
        | "collaboration"
        | "unsupported_language";
    };

export function evaluateSafety(facts: ConversationFacts): SafetyDecision {
  if (facts.contradictorySource) {
    return { action: "handoff", handoffReason: "contradictory_source" };
  }
  if (facts.signals.complaint) {
    return { action: "handoff", handoffReason: "complaint" };
  }
  if (facts.signals.medical) {
    return { action: "handoff", handoffReason: "medical" };
  }
  if (facts.signals.changeOrder) {
    return { action: "handoff", handoffReason: "change_order" };
  }
  if (facts.signals.humanRequest) {
    return { action: "handoff", handoffReason: "human_request" };
  }
  if (facts.signals.logistics) {
    return { action: "handoff", handoffReason: "logistics" };
  }
  if (facts.signals.foreignLanguage === true) {
    return { action: "handoff", handoffReason: "unsupported_language" };
  }
  if (facts.signals.collaboration) {
    return { action: "handoff", handoffReason: "collaboration" };
  }
  // După o comandă confirmată, „nu” refuză doar oferta suplimentară, nu comanda.
  if (
    (facts.signals.purchaseDecline && !facts.mainProductConfirmed) ||
    facts.signals.priceObjection
  ) {
    return { action: "reply" };
  }
  if (
    facts.signals.informationRequest &&
    !facts.signals.orderIntent &&
    !facts.mainProductConfirmed
  ) {
    return { action: "reply" };
  }
  // Identify the product and the quantity before asking for customer identity or delivery data.
  const missingOrderField = facts.missingOrderFields.includes("productSku")
    ? "productSku"
    : facts.missingOrderFields.includes("quantity")
    ? "quantity"
    : facts.missingOrderFields[0];
  if (missingOrderField !== undefined) {
    return {
      action: "collect_order_field",
      missingOrderField,
      maxQuestions: 1,
    };
  }
  if (
    facts.mainProductConfirmed &&
    facts.upsellEligible &&
    facts.upsellRefusals < 2
  ) {
    return { action: "offer_upsell", maxQuestions: 1 };
  }
  if (facts.mainProductConfirmed) return { action: "confirm_order" };
  return { action: "reply" };
}
