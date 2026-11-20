import { zodTextFormat } from "openai/helpers/zod";
import { describe, expect, it } from "vitest";

import { modelDecisionBodySchema } from "../../src/ai/types.js";

describe("model decision structured output schema", () => {
  const baseDecision = {
    action: "reply" as const,
    language: "RO" as const,
    replyText: "Prețul este 269 lei.",
    missingOrderField: null,
    upsellSku: null,
    handoffReason: null,
  };

  it("requires a numeric value for price facts", () => {
    expect(
      modelDecisionBodySchema.safeParse({
        ...baseDecision,
        factsUsed: [
          { sourceId: "ad-route:stick", kind: "price", value: "269 MDL" },
        ],
      }).success,
    ).toBe(false);
    expect(
      modelDecisionBodySchema.safeParse({
        ...baseDecision,
        factsUsed: [
          { sourceId: "ad-route:stick", kind: "price", value: 269 },
        ],
      }).success,
    ).toBe(true);
  });

  it("converts to the strict Responses API JSON schema", () => {
    expect(() =>
      zodTextFormat(modelDecisionBodySchema, "seller_decision"),
    ).not.toThrow();
  });
});
