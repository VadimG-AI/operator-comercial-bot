import type { SellerOffer } from "../ai/catalog.js";
import {
  buildSellerContext,
  type SellerRule,
} from "../ai/contextBuilder.js";
import {
  deriveConversationState,
  type ConversationMessage,
  type KnownOrderFields,
  type SellerLanguage,
} from "../ai/conversationState.js";
import { generateSellerDecision } from "../ai/seller.js";
import type {
  AiModelClient,
  SellerDecision,
} from "../ai/types.js";
import type { SafetyAction } from "../ai/safetyRules.js";
import {
  buildCatalog,
  decideSellerV3,
  hardHandoffReason,
  sellerV3DecisionSchema,
  toSellerDecision,
  type AdProductHint,
  type SellerV3Client,
  type SellerV3Input,
} from "../ai/sellerV3.js";
import type { RuntimeKnowledge } from "../ai/runtimeKnowledge.js";

export interface DialogueCase {
  id: string;
  language: SellerLanguage;
  category: string;
  messages: ConversationMessage[];
  knownOrder: KnownOrderFields;
  mainProductConfirmed?: boolean;
  upsellEligible?: boolean;
  priorUpsellRefusals?: number;
  contradictorySource?: boolean;
  allowedSkus?: string[];
  selectedOffer?: SellerOffer;
  catalogOffers?: SellerOffer[];
  rules?: SellerRule[];
  expectedAction?: SafetyAction;
  expectedHandoff?: boolean;
}

export interface DialogueResult {
  caseData: DialogueCase;
  decision: SellerDecision;
  derivedLanguage: SellerLanguage;
  upsellRefusals: number;
}

function selectedAdProduct(
  caseData: DialogueCase,
  knowledge: RuntimeKnowledge,
): AdProductHint | undefined {
  const selectedOffer = caseData.selectedOffer;
  if (selectedOffer === undefined) return undefined;

  const product = knowledge.products.find(
    (candidate) => candidate.sku === selectedOffer.sku,
  );
  const route = knowledge.adRoutes.find((candidate) =>
    candidate.allowedSkus.includes(selectedOffer.sku),
  );
  const runtimeOffer = knowledge.offers.find(
    (candidate) =>
      candidate.sku === selectedOffer.sku &&
      candidate.quantity === selectedOffer.quantity &&
      candidate.status === "active",
  );
  const productName = product?.name ?? route?.productName;
  if (productName === undefined || runtimeOffer === undefined) {
    throw new Error(`selected_offer_missing_runtime_context:${selectedOffer.sku}`);
  }

  return {
    productName,
    skus: [selectedOffer.sku],
    shades: route?.shades ?? {},
    offers: [
      {
        quantity: selectedOffer.quantity,
        price: selectedOffer.price,
        deliveryIncluded: runtimeOffer.deliveryIncluded,
      },
    ],
    sourceId: selectedOffer.sourceId,
  };
}

function isV3UpsellProposal(
  result: Awaited<ReturnType<typeof decideSellerV3>>,
  caseData: DialogueCase,
): boolean {
  const mainSku = caseData.knownOrder.productSku;
  const proposedSku = result.decision.understanding.productSku;
  return (
    result.decision.action === "reply" &&
    caseData.mainProductConfirmed === true &&
    caseData.upsellEligible === true &&
    mainSku !== undefined &&
    proposedSku !== null &&
    proposedSku !== mainSku &&
    (caseData.allowedSkus?.includes(proposedSku) ?? false)
  );
}

export async function runDialogue(
  caseData: DialogueCase,
  client: AiModelClient,
): Promise<DialogueResult> {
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
  const entryOffers =
    caseData.selectedOffer === undefined ? [] : [caseData.selectedOffer];
  const context = buildSellerContext({
    facts,
    entryOffers,
    catalogOffers: caseData.catalogOffers ?? [],
    rules: caseData.rules ?? [
      {
        sourceId: "policy:grounding",
        text: "Nu inventa prețuri, produse, efecte sau reduceri.",
      },
    ],
    priorOrders: [],
    allowedSkus: caseData.allowedSkus ??
      (caseData.knownOrder.productSku === undefined
        ? []
        : [caseData.knownOrder.productSku]),
  });
  const decision = await generateSellerDecision({
    context,
    client,
    promptVersion: "seller-v1-offline",
    modelName: "offline-candidate",
  });
  return {
    caseData,
    decision,
    derivedLanguage: facts.language,
    upsellRefusals: facts.upsellRefusals,
  };
}

export async function runDialogueV3(
  caseData: DialogueCase,
  client: SellerV3Client,
  knowledge: RuntimeKnowledge,
): Promise<DialogueResult> {
  const messages = caseData.messages.map((message) => ({
    role: message.role === "customer" ? ("client" as const) : ("pagina" as const),
    text: message.text,
  }));
  const lastClientMessage = [...messages]
    .reverse()
    .find((message) => message.role === "client");
  const mustHandOff = lastClientMessage === undefined
    ? undefined
    : hardHandoffReason(lastClientMessage.text);
  const scopedSkus = new Set([
    ...(caseData.allowedSkus ?? []),
    ...(caseData.knownOrder.productSku === undefined
      ? []
      : [caseData.knownOrder.productSku]),
    ...(caseData.selectedOffer === undefined
      ? []
      : [caseData.selectedOffer.sku]),
  ]);
  const catalog = buildCatalog(knowledge).filter(
    (line) => scopedSkus.size === 0 || scopedSkus.has(line.sku),
  );
  const adProduct = selectedAdProduct(caseData, knowledge);
  const input: SellerV3Input = {
    messages,
    playbook: knowledge.playbook ?? "",
    catalog,
    ...(adProduct === undefined ? {} : { adProduct }),
    ...(mustHandOff === undefined ? {} : { mustHandOff }),
  };
  const schemaValidatedClient: SellerV3Client = {
    async decideV3(candidateInput) {
      const candidate = await client.decideV3(candidateInput);
      return {
        ...sellerV3DecisionSchema.parse(candidate),
        tokenUsage: candidate.tokenUsage,
      };
    },
  };
  const v3Result = await decideSellerV3(schemaValidatedClient, input);
  const convertedDecision = toSellerDecision(
    v3Result,
    input,
    "offline-candidate",
    "seller-v3-offline",
  );
  const decision =
    convertedDecision.action === "reply" &&
    convertedDecision.sendable &&
    convertedDecision.validatorResult !== "rejected" &&
    isV3UpsellProposal(v3Result, caseData)
    ? { ...convertedDecision, action: "offer_upsell" as const }
    : convertedDecision;
  const conversationFacts = deriveConversationState({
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
  return {
    caseData,
    decision,
    derivedLanguage: v3Result.decision.language,
    upsellRefusals: conversationFacts.upsellRefusals,
  };
}
