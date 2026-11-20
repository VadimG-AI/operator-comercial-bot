import { deriveConversationState } from "../ai/conversationState.js";
import { evaluateSafety, type SafetyDecision } from "../ai/safetyRules.js";
import type { DialogueResult } from "./runDialogue.js";

const fieldLabels = {
  customerName: "numele clientului",
  phone: "numărul de telefon",
  address: "adresa de livrare",
  productSku: "produsul dorit",
  quantity: "cantitatea",
} as const;

function expectedDecision(reference: DialogueResult): SafetyDecision {
  const caseData = reference.caseData;
  const facts = deriveConversationState({
    messages: caseData.messages,
    knownOrder: caseData.knownOrder,
    ...(caseData.mainProductConfirmed === undefined
      ? {}
      : { mainProductConfirmed: caseData.mainProductConfirmed }),
    ...(caseData.upsellEligible === undefined
      ? {}
      : { upsellEligible: caseData.upsellEligible }),
    ...(caseData.priorUpsellRefusals === undefined
      ? {}
      : { priorUpsellRefusals: caseData.priorUpsellRefusals }),
    ...(caseData.contradictorySource === undefined
      ? {}
      : { contradictorySource: caseData.contradictorySource }),
  });
  return evaluateSafety(facts);
}

function explainObjective(decision: SafetyDecision): string {
  switch (decision.action) {
    case "reply":
      return "Să răspundă direct la întrebarea sau nevoia clientului, folosind numai informații verificate.";
    case "collect_order_field":
      return `Să ceară o singură informație lipsă: ${fieldLabels[decision.missingOrderField]}.`;
    case "offer_upsell":
      return "Să recomande un singur produs complementar potrivit și să întrebe dacă îl adaugă.";
    case "confirm_order":
      return "Să confirme comanda și să nu mai insiste cu o ofertă suplimentară.";
    case "handoff":
      return "Să oprească răspunsul automat și să transmită conversația unui operator.";
  }
}

function customerSituation(reference: DialogueResult): string[] {
  return reference.caseData.messages
    .filter((message) => message.role === "customer")
    .map((message) => `- Clientul a spus: „${message.text}”`);
}

export function renderOwnerReviewSection(input: {
  conversation: number;
  reference: DialogueResult;
  candidateA: DialogueResult;
  candidateB: DialogueResult;
}): string {
  return [
    `## Cazul ${input.conversation}`,
    "",
    "### Situația clientului",
    ...customerSituation(input.reference),
    "",
    "### Ce trebuie să facă botul",
    explainObjective(expectedDecision(input.reference)),
    "",
    "### Răspunsul A",
    input.candidateA.decision.replyText,
    "",
    "- Bun de trimis clientului — DA sau NU:",
    "- Ce nu este în regulă, dacă ai marcat NU:",
    "",
    "### Răspunsul B",
    input.candidateB.decision.replyText,
    "",
    "- Bun de trimis clientului — DA sau NU:",
    "- Ce nu este în regulă, dacă ai marcat NU:",
    "",
  ].join("\n");
}

export function renderOwnerReviewDocument(sections: readonly string[]): string {
  return [
    "# Verificare simplă a răspunsurilor botului",
    "",
    "Pentru fiecare răspuns scrie doar DA dacă l-ai trimite clientului exact așa sau NU dacă trebuie corectat.",
    "Nu trebuie să dai note și nu trebuie să înțelegi detalii tehnice.",
    "Un model trece numai dacă are cel puțin 45 de răspunsuri marcate DA și zero erori critice automate.",
    "",
    ...sections,
  ].join("\n");
}
