import { expect, test } from "vitest";

import { loadRuntimeKnowledge, resolveRuntimeContext } from "../../src/ai/runtimeKnowledge.js";

test("every approved ad route resolves to a full price list", () => {
  const knowledge = loadRuntimeKnowledge(process.cwd());

  for (const route of knowledge.adRoutes) {
    const context = resolveRuntimeContext(
      [{ role: "customer", text: "Preț?" }],
      knowledge,
      { adId: route.adId },
    );
    expect(context.priceList.length, route.adId).toBeGreaterThan(0);
  }
});
