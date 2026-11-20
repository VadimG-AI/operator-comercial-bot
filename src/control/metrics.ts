import type { Pool } from "pg";

import type { ModelUsage } from "./costs.js";

export function createMetricsRecorder(pool: Pool) {
  return {
    async recordModelUsage(usage: ModelUsage): Promise<void> {
      await pool.query(
        `INSERT INTO model_usage
           (model, input_tokens, cached_input_tokens, output_tokens, effect_key)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          usage.model,
          usage.inputTokens,
          usage.cachedInputTokens,
          usage.outputTokens,
          usage.effectKey ?? null,
        ],
      );
    },
  };
}
