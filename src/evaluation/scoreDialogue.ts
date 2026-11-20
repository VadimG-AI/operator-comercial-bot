import type { DialogueResult } from "./runDialogue.js";

export interface HardGateResult {
  id: string;
  hardFailures: string[];
  repeatedQuestionViolation: boolean;
  languageSwitch: boolean;
  handoffMatches: boolean;
  upsellRuleViolation: boolean;
}

export function scoreDialogue(result: DialogueResult): HardGateResult {
  const questionCount = (result.decision.replyText.match(/\?/g) ?? []).length;
  const repeatedQuestionViolation = questionCount > 1;
  const languageSwitch = result.decision.language !== result.caseData.language;
  const isHandoff = result.decision.action === "handoff";
  const handoffMatches =
    result.caseData.expectedHandoff === undefined ||
    isHandoff === result.caseData.expectedHandoff;
  const upsellRuleViolation =
    result.upsellRefusals >= 2 && result.decision.action === "offer_upsell";
  const actionMismatch =
    result.caseData.expectedAction !== undefined &&
    result.decision.action !== result.caseData.expectedAction;
  const hardFailures: string[] = [];
  if (repeatedQuestionViolation) hardFailures.push("repeated_questions");
  if (languageSwitch) hardFailures.push("language_switch");
  if (!handoffMatches) hardFailures.push("handoff_mismatch");
  if (upsellRuleViolation) hardFailures.push("upsell_after_second_refusal");
  if (actionMismatch) hardFailures.push("action_mismatch");
  if (result.decision.validatorResult === "rejected") {
    hardFailures.push("validator_rejected");
  }
  return {
    id: result.caseData.id,
    hardFailures,
    repeatedQuestionViolation,
    languageSwitch,
    handoffMatches,
    upsellRuleViolation,
  };
}
