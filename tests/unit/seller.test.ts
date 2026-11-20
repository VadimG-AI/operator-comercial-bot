import { describe, expect, test, vi } from "vitest";

import type { AiModelClient, ModelDecision } from "../../src/ai/types.js";
import { deriveConversationState } from "../../src/ai/conversationState.js";
import type { SellerContext } from "../../src/ai/contextBuilder.js";
import { generateSellerDecision } from "../../src/ai/seller.js";

function context(text = "Cât costă?"): SellerContext {
  return {
    facts: deriveConversationState({
      messages: [{ role: "customer", text }],
      knownOrder: { productSku: "ME1010", quantity: 1 },
    }),
    sourcePriority: [
      "entry_offer",
      "approved_catalog",
      "conversation_memory",
      "skin_look_rules",
      "prior_orders",
    ],
    selectedOffer: {
      sourceId: "ad-1",
      sku: "ME1010",
      quantity: 1,
      price: 249,
    },
    rules: [],
    priorOrders: [],
    sourceIds: ["ad-1"],
    allowedSkus: ["ME1010"],
  };
}

function modelDecision(price: number): ModelDecision {
  return {
    action: "collect_order_field",
    language: "RO",
    replyText: `Prețul este ${price} lei. Care sunt numele și prenumele?`,
    factsUsed: [{ sourceId: "ad-1", kind: "price", value: price }],
    missingOrderField: "customerName",
    tokenUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
  };
}

function fakeClient(sequence: ModelDecision[]): AiModelClient & {
  decide: ReturnType<typeof vi.fn>;
} {
  return { decide: vi.fn().mockImplementation(async () => sequence.shift()!) };
}

describe("generateSellerDecision", () => {
  test("regenerates once after grounding failure and returns the valid result", async () => {
    const client = fakeClient([modelDecision(999), modelDecision(249)]);
    const result = await generateSellerDecision({
      context: context(),
      client,
      promptVersion: "seller-v1",
      modelName: "fake-model",
    });

    expect(client.decide).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      sendable: true,
      attempts: 2,
      promptVersion: "seller-v1",
      modelName: "fake-model",
      sourceIds: ["ad-1"],
      validatorResult: "accepted_after_regeneration",
      tokenUsage: { inputTokens: 200, outputTokens: 40, totalTokens: 240 },
    });
  });

  test("second validation failure becomes non-sendable NEEDS_OPERATOR", async () => {
    const client = fakeClient([modelDecision(999), modelDecision(998)]);
    const result = await generateSellerDecision({
      context: context(),
      client,
      promptVersion: "seller-v1",
      modelName: "fake-model",
    });

    expect(client.decide).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      action: "handoff",
      handoffReason: "validator_failed",
      sendable: false,
      attempts: 2,
      validatorResult: "rejected",
    });
  });

  test("mandatory safety handoff does not call the model", async () => {
    const client = fakeClient([modelDecision(249)]);
    const result = await generateSellerDecision({
      context: context("Vreau să vorbesc cu un operator."),
      client,
      promptVersion: "seller-v1",
      modelName: "fake-model",
    });

    expect(client.decide).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      action: "handoff",
      handoffReason: "human_request",
      sendable: false,
      attempts: 0,
      validatorResult: "not_called_safety_handoff",
    });
  });

  test("unverified commercial context hands off without calling the model", async () => {
    const ungroundedContext = context();
    delete ungroundedContext.selectedOffer;
    ungroundedContext.sourceIds = ["shadow-universal-rules-v1"];
    ungroundedContext.allowedSkus = ["ME1010"];
    const client = fakeClient([modelDecision(249), modelDecision(249)]);
    const result = await generateSellerDecision({
      context: ungroundedContext,
      client,
      promptVersion: "seller-v1",
      modelName: "fake-model",
    });

    expect(client.decide).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      action: "handoff",
      handoffReason: "unverified_commercial_context",
      sendable: false,
      attempts: 0,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      validatorResult: "not_called_safety_handoff",
    });
  });

  test("transport failures remain errors for durable queue retry", async () => {
    const client: AiModelClient = {
      decide: vi.fn().mockRejectedValue(new Error("transport_timeout")),
    };
    await expect(
      generateSellerDecision({
        context: context(),
        client,
        promptVersion: "seller-v1",
        modelName: "fake-model",
      }),
    ).rejects.toThrow("transport_timeout");
  });
});
