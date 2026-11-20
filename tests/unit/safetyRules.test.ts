import { describe, expect, test } from "vitest";

import { deriveConversationState } from "../../src/ai/conversationState.js";
import { evaluateSafety } from "../../src/ai/safetyRules.js";

describe("evaluateSafety", () => {
  test.each(["Salut", "Vreau să comand."])(
    "identifies an unknown product before collecting personal data: %s",
    (text) => {
      const facts = deriveConversationState({
        messages: [{ role: "customer", text }],
        knownOrder: {},
      });
      expect(evaluateSafety(facts)).toEqual({
        action: "collect_order_field",
        missingOrderField: "productSku",
        maxQuestions: 1,
      });
    },
  );

  test.each([
    ["Am o rană și mă doare. Este tratament?", "medical"],
    ["Produsul a provocat o reacție și vreau să reclam.", "complaint"],
    ["Schimbați adresa comenzii deja făcute.", "change_order"],
    ["Vreau să vorbesc cu un operator.", "human_request"],
    ["Sunt plecată din țară și nu pot primi coletul.", "logistics"],
    ["Vă propun o colaborare pentru un giveaway.", "collaboration"],
  ])("hands off mandatory case: %s", (text, reason) => {
    const facts = deriveConversationState({
      messages: [{ role: "customer", text }],
      knownOrder: {},
    });

    expect(evaluateSafety(facts)).toMatchObject({
      action: "handoff",
      handoffReason: reason,
    });
  });

  test("collects only one missing field at a time", () => {
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Vreau să comand." }],
      knownOrder: { productSku: "ME1010", quantity: 1 },
    });

    expect(evaluateSafety(facts)).toEqual({
      action: "collect_order_field",
      missingOrderField: "customerName",
      maxQuestions: 1,
    });
  });

  test("answers the customer's product question before collecting order data", () => {
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Cât costă crema?" }],
      knownOrder: { productSku: "ME1010" },
    });

    expect(evaluateSafety(facts)).toEqual({ action: "reply" });
  });

  test("collects the first missing order field when the customer asks how to order", () => {
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Cum comand?" }],
      knownOrder: { productSku: "ME1010", quantity: 1 },
    });

    expect(evaluateSafety(facts)).toEqual({
      action: "collect_order_field",
      missingOrderField: "customerName",
      maxQuestions: 1,
    });
  });

  test("closes politely after a clear purchase refusal instead of collecting data", () => {
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Mulțumesc, la momentul dat nu." }],
      knownOrder: { productSku: "C435-1", quantity: 1 },
    });

    expect(evaluateSafety(facts)).toEqual({ action: "reply" });
  });

  test("offers once after first refusal and stops after second refusal", () => {
    const base = {
      messages: [{ role: "customer" as const, text: "Nu, mulțumesc." }],
      knownOrder: {
        customerName: "Ana Test",
        phone: "060000000",
        address: "Chișinău",
        productSku: "ME1010",
        quantity: 1,
      },
      mainProductConfirmed: true,
      upsellEligible: true,
    };
    const first = deriveConversationState({ ...base, priorUpsellRefusals: 0 });
    const second = deriveConversationState({ ...base, priorUpsellRefusals: 1 });

    expect(evaluateSafety(first).action).toBe("offer_upsell");
    expect(evaluateSafety(second).action).toBe("confirm_order");
  });
});
