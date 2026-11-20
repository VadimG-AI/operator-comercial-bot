import { z } from "zod";

import {
  missingOrderFields,
  reduceOrderState,
} from "../conversation/orderStateReducer.js";
import type { SalesState } from "../conversation/salesState.js";
import {
  snapshotLinesForAcceptedOffer,
  type ConversationOfferSnapshot,
} from "../conversation/offerSnapshot.js";
import type { AttachmentContext } from "../channels/meta/attachmentContext.js";
import {
  hasExplicitPurchaseIntent,
  hasExplicitPurchaseRejection,
} from "../orders/aiOrderDraft.js";
import { resolveDeliveryPolicy } from "../orders/deliveryPolicy.js";
import type { ResolvedProductContext } from "./productContextResolver.js";
import { SELLER_V3_STAGE_VALUES, type SellerV3Stage } from "./salesStage.js";

const nullableName = z.string().trim().min(1).max(160).nullable();
const nullableText = z.string().trim().min(1).max(400).nullable();

const orderPatchSchema = z.object({
  quantity: z.number().int().positive().nullable(),
  acceptedOfferTotal: z.number().finite().nonnegative().nullable(),
  customerName: nullableName,
  phone: z.string().trim().min(1).max(48).nullable(),
  deliveryAddress: z.string().trim().min(1).max(400).nullable(),
  deliveryMethod: z.enum(["courier", "postal"]).nullable(),
  isTransnistria: z.boolean().nullable(),
  confirmedByCustomer: z.boolean().nullable(),
}).strict();

const productPatchSchema = z.object({
  sku: z.string().trim().min(1).max(120).nullable(),
  title: z.string().trim().min(1).max(240).nullable(),
  sourceId: z.string().trim().min(1).max(200).nullable(),
  confidence: z.number().finite().min(0).max(1).nullable(),
}).strict();

const tokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
}).strict();

export const sellerV4DecisionSchema = z.object({
  action: z.enum(["reply", "handoff", "none", "confirm_order"]),
  replyText: z.string().max(2_000),
  intent: z.string().trim().min(1).max(80),
  stage: z.enum(SELLER_V3_STAGE_VALUES),
  orderPatch: orderPatchSchema,
  productPatch: productPatchSchema,
  handoffReason: nullableText,
  evidenceSourceIds: z.array(z.string().trim().min(1).max(200)).max(20),
  tokenUsage: tokenUsageSchema,
}).strict();

export const sellerV4ModelDecisionSchema = sellerV4DecisionSchema
  .omit({ tokenUsage: true })
  .strict();

export type SellerV4Decision = Omit<
  z.infer<typeof sellerV4DecisionSchema>,
  "stage"
> & { stage: SellerV3Stage };
export type SellerV4ModelDecision = Omit<SellerV4Decision, "tokenUsage">;

export type SellerV4Message = {
  role: "customer" | "assistant" | "client" | "pagina";
  text: string;
};

export type SellerV4Input = {
  salesState: SalesState;
  productContext: ResolvedProductContext;
  attachmentContext: AttachmentContext;
  messages: readonly SellerV4Message[];
  playbook: string;
  profileName?: string | null;
  offerSnapshot?: ConversationOfferSnapshot;
  /** Ofertele aprobate curente din foaia Price pentru produsul principal (fără snapshot). */
  catalogOffers?: ReadonlyArray<{ quantity: number; price: number; deliveryIncluded: boolean }>;
  candidateOffers?: ReadonlyArray<{
    sku: string;
    title: string;
    sourceId: string;
    offers: ReadonlyArray<{ quantity: number; price: number; deliveryIncluded: boolean }>;
  }>;
  usagePolicy?: {
    status: string;
    instruction: string | null;
    sourceId: string;
  };
};

export type SellerV4Client = {
  decideV4(input: SellerV4Input): Promise<SellerV4Decision>;
};

export type SellerV4RequestPayload = {
  playbook: string;
  salesState: Pick<
    SalesState,
    | "productSku"
    | "productName"
    | "productSourceId"
    | "productConfidence"
    | "quantity"
    | "acceptedOfferTotal"
    | "customerName"
    | "phone"
    | "deliveryAddress"
    | "deliveryMethod"
    | "isTransnistria"
    | "confirmedByCustomer"
  >;
  productContext: {
    primary: ResolvedProductContext["primary"];
    candidates: ResolvedProductContext["candidates"];
    sourceId: string | null;
    confidence: number;
  };
  attachmentContext:
    | { kind: "none" }
    | { kind: "reaction" }
    | { kind: "image" }
    | { kind: "unsupported"; reason: Extract<AttachmentContext, { kind: "unsupported" }>["reason"] };
  messages: SellerV4Message[];
  profileName: string | null;
  offerSnapshot: ConversationOfferSnapshot | null;
  catalogOffers: Array<{ quantity: number; price: number; deliveryIncluded: boolean }> | null;
  candidateOffers: Array<{
    sku: string;
    title: string;
    sourceId: string;
    offers: Array<{ quantity: number; price: number; deliveryIncluded: boolean }>;
  }>;
  usagePolicy: SellerV4Input["usagePolicy"] | null;
  allowedEvidenceSourceIds: string[];
};

export const SELLER_V4_PLAYBOOK_SOURCE_ID = "seller-playbook-v2";
const MAX_RECENT_MESSAGES = 30;
const MAX_RECENT_MESSAGE_CHARS = 800;
const MAX_CANDIDATES = 5;
const MAX_CANDIDATE_SUMMARY_CHARS = 600;

function compactCandidate(
  candidate: NonNullable<ResolvedProductContext["primary"]>,
): NonNullable<ResolvedProductContext["primary"]> {
  return {
    sku: candidate.sku.slice(0, 120),
    title: candidate.title.slice(0, 240),
    summary: candidate.summary.slice(0, MAX_CANDIDATE_SUMMARY_CHARS),
    sourceId: candidate.sourceId.slice(0, 200),
  };
}

export function buildSellerV4RequestPayload(input: SellerV4Input): SellerV4RequestPayload {
  const candidates = input.productContext.candidates
    .slice(0, MAX_CANDIDATES)
    .map(compactCandidate);
  const primary = input.productContext.primary === null
    ? null
    : compactCandidate(input.productContext.primary);
  const messages = input.messages
    .slice(-MAX_RECENT_MESSAGES)
    .map((message) => ({
      role: message.role,
      text: message.text.slice(-MAX_RECENT_MESSAGE_CHARS),
    }));
  const allowedEvidenceSourceIds = [...new Set([
    SELLER_V4_PLAYBOOK_SOURCE_ID,
    input.salesState.productSourceId,
    input.productContext.sourceId,
    input.offerSnapshot?.sourceId ?? null,
    primary?.sourceId ?? null,
    ...candidates.map((candidate) => candidate.sourceId),
  ].filter((sourceId): sourceId is string =>
    sourceId !== null && sourceId.trim().length > 0,
  ))];
  const attachmentContext: SellerV4RequestPayload["attachmentContext"] =
    input.attachmentContext.kind === "image"
      ? { kind: "image" }
      : input.attachmentContext;

  return {
    playbook: input.playbook,
    salesState: {
      productSku: input.salesState.productSku,
      productName: input.salesState.productName,
      productSourceId: input.salesState.productSourceId,
      productConfidence: input.salesState.productConfidence,
      quantity: input.salesState.quantity,
      acceptedOfferTotal: input.salesState.acceptedOfferTotal,
      customerName: input.salesState.customerName,
      phone: input.salesState.phone,
      deliveryAddress: input.salesState.deliveryAddress,
      deliveryMethod: input.salesState.deliveryMethod,
      isTransnistria: input.salesState.isTransnistria,
      confirmedByCustomer: input.salesState.confirmedByCustomer,
    },
    productContext: {
      primary,
      candidates,
      sourceId: input.productContext.sourceId,
      confidence: input.productContext.confidence,
    },
    attachmentContext,
    messages,
    profileName: input.profileName ?? null,
    offerSnapshot: input.offerSnapshot ?? null,
    catalogOffers: input.offerSnapshot === undefined && input.catalogOffers !== undefined
      ? input.catalogOffers.slice(0, 6).map((offer) => ({ ...offer }))
      : null,
    candidateOffers: (input.candidateOffers ?? []).slice(0, MAX_CANDIDATES).map((candidate) => ({
      sku: candidate.sku,
      title: candidate.title,
      sourceId: candidate.sourceId,
      offers: candidate.offers.slice(0, 6).map((offer) => ({ ...offer })),
    })),
    usagePolicy: input.usagePolicy ?? null,
    allowedEvidenceSourceIds,
  };
}

export function sellerV4SystemPrompt(): string {
  return [
    "Skin Look seller v4. Return only the structured decision.",
    "Follow the supplied owner-approved playbook exactly. It overrides your style preferences.",
    "Use only the supplied playbook, resolved product context, conversation offer snapshot, cumulative order state, recent messages, and their source IDs. The candidate list is not a full catalog.",
    "When offerSnapshot is present, it is the exact verified historical offer for this conversation and overrides current catalog prices. Never replace it with a catalog price.",
    "catalogOffers, when present, are the current owner-approved prices of the primary product: price for that quantity; deliveryIncluded=false means +40 lei delivery. Quote prices only from offerSnapshot or catalogOffers. When both are null, never state or estimate a price: ask which product the customer means or choose handoff.",
    "candidateOffers contains the verified candidate products and their prices. Use the conversation to choose among them and return that exact candidate in productPatch; do not invent another SKU.",
    "acceptedOfferTotal is the verified PRODUCT offer price only. Do not add the 40 lei delivery fee to acceptedOfferTotal; mention delivery separately in replyText.",
    "usagePolicy, when present, is the verified product-use information. Interpret it yourself; never invent missing instructions.",
    `Set stage to exactly one of: ${SELLER_V3_STAGE_VALUES.join(", ")}. Use order_complete only for a complete order after the customer's explicit confirmation.`,
    "Do not invent products, prices, product effects, delivery rules, customer data, or order status. Preserve known order fields; null means no patch.",
    "Ask at most one question in replyText. Use the customer's latest language (Romanian or Russian).",
    "When no product, ad, landing, primary, or candidates are available but the customer asks a clear product-specific question such as price, do not hand off: ask one clarification question about which product they mean.",
    "An attached image is usually a screenshot of the Skin Look ad the customer came from: if it shows the product, treat that product as the one the customer wants and never ask which product they mean or whether they are interested in it.",
    "When the product is clear (ad, landing, image, offer snapshot, or the conversation) and the quantity is still unknown, answer the customer's question and end with exactly one question about quantity: Romanian «Câte bucăți doriți?», Russian «Сколько штук хотите?».",
    "For courier delivery, profileName is the customer's name: do not ask for first and last name when profileName is present. Ask the customer for first and last name only for postal delivery or Transnistria.",
    "Choose handoff only for the playbook's operator cases or when a safe order cannot be established. Use none for reactions that need no answer.",
    "Choose confirm_order as soon as the cumulative conversation shows explicit purchase intent and all required order fields plus a verified product and offer are present. Do not require or ask for a separate confirmation after the customer has already chosen the product/quantity and provided the delivery data.",
    "Never ask again for an order field that is already present in salesState or clearly supplied in the conversation. Ask only for the first genuinely missing field.",
    "Never claim that an order was registered. For confirm_order, leave replyText empty; the order pipeline handles the next step.",
    "Set evidenceSourceIds only to IDs from allowedEvidenceSourceIds. Return null for patch values that are not being changed.",
  ].join(" ");
}

function normalizeForComparison(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLocaleLowerCase("ro-MD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function atMostOneQuestion(text: string): string {
  const questionMark = text.indexOf("?");
  return questionMark === -1 ? text : text.slice(0, questionMark + 1).trim();
}

function isCustomerRole(role: SellerV4Message["role"]): boolean {
  return role === "customer" || role === "client";
}

function isExplicitConfirmation(text: string): boolean {
  const normalized = normalizeForComparison(text);
  return /^(?:(?:da|ok|okay|yes)\s+)?(?:da|ok|okay|yes|ок(?:ей)?|confirm(?:\s+comanda)?|accept(?:\s+(?:oferta|comanda))?|sunt\s+de\s+acord|corect|exact|podtverzhdayu|да|подтверждаю|согласен(?:\s+с\s+заказом)?|верно)$/iu
    .test(normalized);
}

function containsAmountAndCurrency(text: string, amount: number): boolean {
  const amountText = String(amount).replace(/\.(\d)0+$/u, ".$1");
  const amountPattern = amountText
    .split(".")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("[.,]");
  return new RegExp(
    `(?:^|\\s)${amountPattern}(?:[.,]0+)?\\s*(?:lei|mdl|лей|леи)(?=\\s|$|[.,])`,
    "iu",
  ).test(normalizeForComparison(text));
}

function assistantSummarizedOrder(
  input: SellerV4Input,
  latestCustomerIndex: number,
  state: SalesState,
): boolean {
  const latestAssistant = input.messages
    .slice(0, latestCustomerIndex)
    .filter((message) => message.role === "assistant" || message.role === "pagina")
    .at(-1);
  const productTitle = input.productContext.primary?.title ?? state.productName;
  if (
    latestAssistant === undefined ||
    productTitle === null ||
    state.quantity === null ||
    state.acceptedOfferTotal === null
  ) {
    return false;
  }

  const summary = normalizeForComparison(latestAssistant.text);
  const normalizedProduct = normalizeForComparison(productTitle);
  const hasProduct = normalizedProduct.length > 0 && summary.includes(normalizedProduct);
  const hasQuantity = new RegExp(
    `(?:^|\\s)${state.quantity}\\s*(?:buc(?:ata|ati)?|шт)(?=\\s|$|[.,])`,
    "iu",
  ).test(summary);

  return hasProduct && hasQuantity && containsAmountAndCurrency(summary, state.acceptedOfferTotal);
}

function confirmationQuestion(input: SellerV4Input, state: SalesState): string {
  const title = (input.productContext.primary?.title ?? state.productName ?? "comanda")
    .replace(/[?؟]/gu, "")
    .trim();
  const quantity = state.quantity ?? 0;
  const total = state.acceptedOfferTotal ?? 0;
  const latestCustomerMessage = input.messages
    .filter((message) => isCustomerRole(message.role))
    .at(-1)?.text ?? "";
  if (/[\u0400-\u04ff]/u.test(latestCustomerMessage)) {
    return `Подтверждаете заказ: ${title}, ${quantity} шт., всего ${total} лей?`;
  }
  return `Confirmați comanda pentru ${title}, ${quantity} buc., în total ${total} lei?`;
}

function completeOrderForConfirmation(
  input: SellerV4Input,
  decision: SellerV4Decision,
): { state: SalesState; missingFields: string[] } {
  const state = reduceOrderState(input.salesState, decision.orderPatch);
  const policy = resolveDeliveryPolicy(input.messages, {
    deliveryMethod: state.deliveryMethod,
    isTransnistria: state.isTransnistria,
    ...(input.profileName === undefined ? {} : { profileName: input.profileName }),
  });
  const missingFields: string[] = missingOrderFields({
    quantity: state.quantity,
    acceptedOfferTotal: state.acceptedOfferTotal,
    customerName: state.customerName,
    phone: state.phone,
    deliveryAddress: state.deliveryAddress,
    deliveryMethod: state.deliveryMethod,
    isTransnistria: state.isTransnistria,
    confirmedByCustomer: state.confirmedByCustomer,
  }, policy);
  const currentProductSku = input.productContext.primary?.sku ?? state.productSku;
  const currentProductSourceId =
    input.productContext.sourceId ??
    input.productContext.primary?.sourceId ??
    state.productSourceId;
  const currentProductConfidence =
    input.productContext.confidence || state.productConfidence || 0;
  if (
    currentProductSku === null ||
    currentProductSourceId === null ||
    currentProductSourceId.trim().length === 0 ||
    currentProductConfidence <= 0 ||
    (input.productContext.primary !== null &&
      state.productSku !== null &&
      input.productContext.primary.sku !== state.productSku)
  ) {
    missingFields.push("product");
  }
  if (
    input.offerSnapshot !== undefined &&
    (currentProductSku === null ||
      state.quantity === null ||
      state.acceptedOfferTotal === null ||
      snapshotLinesForAcceptedOffer(
        input.offerSnapshot,
        currentProductSku,
        state.quantity,
        state.acceptedOfferTotal,
      ) === undefined)
  ) {
    missingFields.push("offer_snapshot");
  }
  return { state, missingFields };
}

function explicitPurchaseIsComplete(
  input: SellerV4Input,
  decision: SellerV4Decision,
): boolean {
  if (input.salesState.confirmedByCustomer === true) return false;
  if (decision.action !== "reply") return false;
  if (hasExplicitPurchaseRejection(input.messages)) return false;
  const normalizedReply = normalizeForComparison(decision.replyText);
  const modelRecognizedOrder =
    decision.stage === "order_complete" ||
    decision.intent === "order_confirmation" ||
    (/\bconfirm\w*\b/iu.test(normalizedReply) && /\bcomand\w*\b/iu.test(normalizedReply));
  if (!hasExplicitPurchaseIntent(input.messages) && !modelRecognizedOrder) return false;
  const { state, missingFields } = completeOrderForConfirmation(input, decision);
  if (missingFields.length > 0 || state.quantity === null || state.acceptedOfferTotal === null) {
    return false;
  }
  const sku = input.productContext.primary?.sku ?? state.productSku;
  if (sku === null) return false;
  if (input.offerSnapshot !== undefined) {
    return snapshotLinesForAcceptedOffer(
      input.offerSnapshot,
      sku,
      state.quantity,
      state.acceptedOfferTotal,
    ) !== undefined;
  }
  return input.catalogOffers?.filter((offer) =>
    offer.quantity === state.quantity && offer.price === state.acceptedOfferTotal,
  ).length === 1;
}

export function promoteCompleteExplicitPurchase(
  input: SellerV4Input,
  decision: SellerV4Decision,
): SellerV4Decision {
  if (!explicitPurchaseIsComplete(input, decision)) return decision;
  return {
    ...decision,
    action: "confirm_order",
    replyText: "",
    intent: "order_confirmation",
    handoffReason: null,
    orderPatch: { ...decision.orderPatch, confirmedByCustomer: true },
  };
}

function allowedEvidence(input: SellerV4Input, sourceIds: readonly string[]): string[] {
  const allowed = new Set(buildSellerV4RequestPayload(input).allowedEvidenceSourceIds);
  return sourceIds.filter((sourceId) => allowed.has(sourceId));
}

export function guardSellerV4Decision(
  input: SellerV4Input,
  decision: SellerV4Decision,
): SellerV4Decision {
  const guarded: SellerV4Decision = {
    ...decision,
    orderPatch: {
      ...decision.orderPatch,
      confirmedByCustomer: decision.action === "confirm_order"
        ? decision.orderPatch.confirmedByCustomer
        : null,
    },
    replyText: atMostOneQuestion(decision.replyText),
    evidenceSourceIds: allowedEvidence(input, decision.evidenceSourceIds),
  };
  const promoted = promoteCompleteExplicitPurchase(input, guarded);
  if (promoted.action === "confirm_order" && guarded.action !== "confirm_order") return promoted;
  if (decision.action !== "confirm_order") return guarded;

  const { state, missingFields } = completeOrderForConfirmation(input, decision);
  if (missingFields.length > 0) {
    return {
      ...guarded,
      action: "handoff",
      replyText: "",
      intent: "order_incomplete",
      handoffReason: missingFields.includes("offer_snapshot")
        ? "confirm_order_offer_snapshot_mismatch"
        : "confirm_order_missing_required_fields",
      orderPatch: { ...decision.orderPatch, confirmedByCustomer: null },
    };
  }

  const latestCustomerIndex = input.messages.findLastIndex((message) =>
    isCustomerRole(message.role),
  );
  const latestMessage = input.messages.at(-1);
  const customerConfirmed =
    latestCustomerIndex >= 0 &&
    latestMessage !== undefined &&
    isCustomerRole(latestMessage.role) &&
    isExplicitConfirmation(latestMessage.text);
  if (
    !customerConfirmed ||
    !assistantSummarizedOrder(input, latestCustomerIndex, state)
  ) {
    return {
      ...guarded,
      action: "reply",
      replyText: atMostOneQuestion(confirmationQuestion(input, state)),
      intent: "order_confirmation",
      handoffReason: null,
      orderPatch: { ...decision.orderPatch, confirmedByCustomer: null },
    };
  }

  return {
    ...guarded,
    action: "confirm_order",
    replyText: "",
    intent: "order_confirmation",
    handoffReason: null,
    orderPatch: { ...decision.orderPatch, confirmedByCustomer: true },
  };
}
