import { z } from "zod";

import type { SellerContext } from "./contextBuilder.js";
import type { OrderField, SellerLanguage } from "./conversationState.js";
import type { SafetyAction } from "./safetyRules.js";

const factSource = { sourceId: z.string() };
const modelFactUsedSchema = z.discriminatedUnion("kind", [
  z.object({ ...factSource, kind: z.literal("price"), value: z.number() }),
  z.object({ ...factSource, kind: z.literal("sku"), value: z.string() }),
  z.object({ ...factSource, kind: z.literal("product"), value: z.string() }),
  z.object({ ...factSource, kind: z.literal("policy"), value: z.string() }),
  z.object({ ...factSource, kind: z.literal("delivery"), value: z.string() }),
]);

export const modelDecisionBodySchema = z.object({
  action: z.enum([
    "reply",
    "collect_order_field",
    "offer_upsell",
    "confirm_order",
    "handoff",
  ]),
  language: z.enum(["RO", "RU"]),
  replyText: z.string(),
  factsUsed: z.array(modelFactUsedSchema),
  missingOrderField: z
    .enum(["customerName", "phone", "address", "productSku", "quantity"])
    .nullable(),
  upsellSku: z.string().nullable(),
  handoffReason: z.string().nullable(),
});

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ModelFactUsed {
  sourceId: string;
  kind: "price" | "sku" | "product" | "policy" | "delivery";
  value: string | number;
}

export interface ModelDecision {
  action: SafetyAction;
  language: SellerLanguage;
  replyText: string;
  factsUsed: ModelFactUsed[];
  missingOrderField?: OrderField;
  upsellSku?: string;
  handoffReason?: string;
  tokenUsage: TokenUsage;
}

export interface DecisionValidationIssue {
  code: string;
  detail: string;
}

export interface SellerDecision extends ModelDecision {
  sendable: boolean;
  validationIssues: DecisionValidationIssue[];
  attempts: number;
  promptVersion: string;
  modelName: string;
  sourceIds: string[];
  validatorResult:
    | "accepted"
    | "accepted_after_regeneration"
    | "rejected"
    | "not_called_safety_handoff";
}

export interface AiModelClient {
  decide(input: SellerContext): Promise<ModelDecision>;
}

export interface SellerInput {
  context: SellerContext;
  client: AiModelClient;
  promptVersion: string;
  modelName: string;
}
