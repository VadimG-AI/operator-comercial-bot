export type ModelUsage = {
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  effectKey?: string;
};

export type ModelPriceTable = Record<
  string,
  { inputPerMillion: number; cachedInputPerMillion: number; outputPerMillion: number }
>;

export type Money = { currency: "USD"; amount: number | "unknown" };

export function calculateCost(usage: ModelUsage, priceTable: ModelPriceTable): Money {
  const prices = priceTable[usage.model];
  if (prices === undefined) return { currency: "USD", amount: "unknown" };
  const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
  const uncached = usage.inputTokens - cached;
  const amount =
    (uncached * prices.inputPerMillion +
      cached * prices.cachedInputPerMillion +
      usage.outputTokens * prices.outputPerMillion) /
    1_000_000;
  return { currency: "USD", amount };
}
