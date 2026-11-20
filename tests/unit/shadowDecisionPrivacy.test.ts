import { describe, expect, test } from "vitest";

import type { SellerDecision } from "../../src/ai/types.js";
import { safeDecision } from "../../src/workers/shadowReviewJob.js";

const approvedSource = "ad-route:1234567890123456";

function decision(): SellerDecision {
  return {
    action: "reply",
    language: "RO",
    replyText: "Telefon de test +373 600 12 345, test@example.com",
    factsUsed: [
      { kind: "price", sourceId: approvedSource, value: 269 },
      { kind: "policy", sourceId: approvedSource, value: "Telefon +373 600 12 345" },
    ],
    tokenUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    sendable: true,
    validationIssues: [],
    attempts: 1,
    promptVersion: "synthetic-test",
    modelName: "synthetic-test",
    sourceIds: [approvedSource],
    validatorResult: "accepted",
  };
}

describe("persisted seller decision privacy", () => {
  test("preserves approved source references while masking free-text PII", () => {
    const original = decision();
    const persisted = safeDecision(original, [approvedSource]);

    expect(persisted.sourceIds).toEqual([approvedSource]);
    expect(persisted.factsUsed.map((fact) => fact.sourceId)).toEqual([
      approvedSource, approvedSource,
    ]);
    expect(persisted.factsUsed[0]?.value).toBe(269);
    expect(persisted.replyText).not.toContain("600");
    expect(persisted.replyText).not.toContain("test@example.com");
    expect(persisted.factsUsed[1]?.value).not.toContain("600");
    expect(original.replyText).toContain("600");
  });

  test("does not exempt unapproved source fields from privacy masking", () => {
    const original = decision();
    original.sourceIds.push("unapproved:+373 600 12 345");
    original.factsUsed.push({
      kind: "policy", sourceId: "unapproved:+373 600 12 345", value: "Unknown",
    });
    const persisted = safeDecision(original, [approvedSource]);

    expect(persisted.sourceIds[1]).not.toContain("600");
    expect(persisted.factsUsed[2]?.sourceId).not.toContain("600");
  });
});
