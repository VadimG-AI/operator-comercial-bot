import { describe, expect, test } from "vitest";

import { calculateCost } from "../../src/control/costs.js";

describe("model cost accounting", () => {
  test("prices uncached input, cached input and output separately", () => {
    expect(
      calculateCost(
        { model: "gpt-test", inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 200_000 },
        { "gpt-test": { inputPerMillion: 2, cachedInputPerMillion: 0.5, outputPerMillion: 8 } },
      ),
    ).toEqual({ currency: "USD", amount: 3 });
  });

  test("unknown model price is explicit instead of silently zero", () => {
    expect(
      calculateCost(
        { model: "future-model", inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 },
        {},
      ),
    ).toEqual({ currency: "USD", amount: "unknown" });
  });
});
