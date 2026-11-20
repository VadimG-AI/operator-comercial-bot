import { describe, expect, it } from "vitest";

import type {
  RuntimeContext,
  RuntimeKnowledge,
} from "../../src/ai/runtimeKnowledge.js";

describe("historical product recovery for seller v4", () => {
  it("builds a verified product hint from resolved conversation history without a referral", async () => {
    const workerModule = await import("../../src/workers/shadowReviewJob.js") as Record<
      string,
      unknown
    >;
    const helper = workerModule.buildHistoricalProductHint;
    expect(typeof helper).toBe("function");
    if (typeof helper !== "function") return;

    const context: RuntimeContext = {
      knownOrder: {
        quantity: 1,
      },
      catalogOffers: [
        {
          sku: "SD51209",
          quantity: 1,
          price: 260,
          deliveryIncluded: false,
          status: "active",
          sourceId: "Price!D9:F9",
        },
      ],
      rules: [],
      allowedSkus: ["SD51209"],
      variantLabels: {},
      contradictorySource: false,
      priceList: [
        {
          sku: "SD51209",
          quantity: 1,
          price: 260,
          deliveryIncluded: false,
          status: "active",
          sourceId: "Price!D9:F9",
        },
      ],
      productDescription: "Cremă facială pentru hidratare și îngrijire anti-rid.",
    };
    const knowledge: RuntimeKnowledge = {
      products: [
        {
          sku: "SD51209",
          name: "Cremă facială cu mucină de melc și colagen",
          description: "Cremă facială pentru hidratare și îngrijire anti-rid.",
          status: "active",
          sourceId: "Price!B9:C9",
        },
      ],
      offers: context.priceList,
      rules: [],
      adRoutes: [],
    };

    expect(helper(context, knowledge, "SD51209")).toEqual({
      productName: "Cremă facială cu mucină de melc și colagen",
      skus: ["SD51209"],
      shades: {},
      offers: [{ quantity: 1, price: 260, deliveryIncluded: false }],
      description: "Cremă facială pentru hidratare și îngrijire anti-rid.",
      sourceId: "Price!B9:C9",
    });
  });
});
