import { evaluateSafety } from "./safetyRules.js";
import { hasVerifiedCommercialContext } from "./commercialContext.js";
import type {
  DecisionValidationIssue,
  ModelDecision,
  SellerDecision,
  SellerInput,
  TokenUsage,
} from "./types.js";
import { validateSellerDecision } from "./validateDecision.js";

function addUsage(decisions: readonly ModelDecision[]): TokenUsage {
  return decisions.reduce<TokenUsage>(
    (sum, decision) => ({
      inputTokens: sum.inputTokens + decision.tokenUsage.inputTokens,
      outputTokens: sum.outputTokens + decision.tokenUsage.outputTokens,
      totalTokens: sum.totalTokens + decision.tokenUsage.totalTokens,
    }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  );
}

function handoffReply(language: "RO" | "RU"): string {
  return language === "RU"
    ? "Передаю разговор оператору для проверки."
    : "Transmit conversația unui operator pentru verificare.";
}

function safetyHandoff(input: SellerInput): SellerDecision | null {
  const safety = evaluateSafety(input.context.facts);
  const reason = input.context.handoffReason ??
    (safety.action === "handoff"
      ? safety.handoffReason
      : !hasVerifiedCommercialContext(input.context)
      ? "unverified_commercial_context"
      : undefined);
  if (reason === undefined) return null;
  return {
    action: "handoff",
    language: input.context.facts.language,
    replyText: handoffReply(input.context.facts.language),
    factsUsed: [],
    handoffReason: reason,
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    sendable: false,
    validationIssues: [],
    attempts: 0,
    promptVersion: input.promptVersion,
    modelName: input.modelName,
    sourceIds: [...input.context.sourceIds],
    validatorResult: "not_called_safety_handoff",
  };
}

export async function generateSellerDecision(
  input: SellerInput,
): Promise<SellerDecision> {
  const deterministicHandoff = safetyHandoff(input);
  if (deterministicHandoff !== null) return deterministicHandoff;

  const decisions: ModelDecision[] = [];
  let lastIssues: DecisionValidationIssue[] = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const modelDecision = await input.client.decide(input.context);
    decisions.push(modelDecision);
    const validated = validateSellerDecision(modelDecision, input.context);
    if (!Array.isArray(validated)) {
      return {
        ...validated,
        tokenUsage: addUsage(decisions),
        attempts: attempt,
        promptVersion: input.promptVersion,
        modelName: input.modelName,
        sourceIds: [...input.context.sourceIds],
        validatorResult:
          attempt === 1 ? "accepted" : "accepted_after_regeneration",
      };
    }
    lastIssues = validated;
  }

  return {
    action: "handoff",
    language: input.context.facts.language,
    replyText: handoffReply(input.context.facts.language),
    factsUsed: [],
    handoffReason: "validator_failed",
    tokenUsage: addUsage(decisions),
    sendable: false,
    validationIssues: lastIssues,
    attempts: 2,
    promptVersion: input.promptVersion,
    modelName: input.modelName,
    sourceIds: [...input.context.sourceIds],
    validatorResult: "rejected",
  };
}
