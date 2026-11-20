import { describe, expect, test } from "vitest";

import { renderOwnerReviewSection } from "../../src/evaluation/renderOwnerReview.js";
import type { DialogueResult } from "../../src/evaluation/runDialogue.js";

function result(replyText: string): DialogueResult {
  return {
    caseData: {
      id: "SIMPLE-01",
      language: "RO",
      category: "test",
      messages: [
        { role: "customer", text: "Vreau crema pentru călcâie." },
        { role: "assistant", text: "confirmă comanda" },
        { role: "customer", text: "Am și pielea foarte îngroșată." },
      ],
      knownOrder: { productSku: "ME1010", quantity: 1 },
      mainProductConfirmed: true,
      upsellEligible: true,
    },
    decision: {
      action: "offer_upsell",
      language: "RO",
      replyText,
      factsUsed: [],
      tokenUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      sendable: true,
      validationIssues: [],
      attempts: 1,
      promptVersion: "test",
      modelName: "candidate",
      sourceIds: [],
      validatorResult: "accepted",
    },
    derivedLanguage: "RO",
    upsellRefusals: 0,
  };
}

describe("owner review renderer", () => {
  test("shows a plain-language situation and yes/no fields without technical assistant fragments", () => {
    const output = renderOwnerReviewSection({
      conversation: 1,
      reference: result("Referință"),
      candidateA: result("Răspuns A"),
      candidateB: result("Răspuns B"),
    });

    expect(output).toContain("Situația clientului");
    expect(output).toContain("Vreau crema pentru călcâie");
    expect(output).toContain("Am și pielea foarte îngroșată");
    expect(output).not.toContain("confirmă comanda");
    expect(output).toContain("Ce trebuie să facă botul");
    expect(output).toContain("o singură informație lipsă: numele clientului");
    expect(output).toContain("Bun de trimis clientului — DA sau NU:");
    expect(output).not.toContain("Scor A (1–5)");
  });
});
