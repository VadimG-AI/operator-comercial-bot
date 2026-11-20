import { describe, expect, test } from "vitest";

import { buildSellerContext } from "../../src/ai/contextBuilder.js";
import { deriveConversationState } from "../../src/ai/conversationState.js";
import { buildOpenAiSellerInput } from "../../src/ai/openAiClient.js";

describe("OpenAI seller input", () => {
  test("includes the deterministic permitted action and missing field", () => {
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Vreau să comand." }],
      knownOrder: { productSku: "ME1010", quantity: 1 },
    });
    const context = buildSellerContext({
      facts,
      entryOffers: [],
      catalogOffers: [],
      rules: [],
      priorOrders: [],
    });

    expect(buildOpenAiSellerInput(context)).toMatchObject({
      requiredDecision: {
        action: "collect_order_field",
        missingOrderField: "customerName",
      },
      responseRequirements: {
        priceCurrency: "MDL/lei",
        customerFullNamePrompt: "nume și prenume",
      },
    });
  });
});
