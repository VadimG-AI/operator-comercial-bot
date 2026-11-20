import type { CatalogLine } from "../ai/sellerV3.js";
import { resolveProductContext } from "../ai/productContextResolver.js";
import {
  promoteCompleteExplicitPurchase,
  type SellerV4Client,
  type SellerV4Decision,
  type SellerV4Input,
  type SellerV4Message,
} from "../ai/sellerV4.js";
import type { ResolvedProductContext } from "../ai/productContextResolver.js";
import type { DecisionValidationIssue, SellerDecision } from "../ai/types.js";
import { groundedCustomerCorrections } from "../conversation/customerCorrections.js";
import type { OrderStateField } from "../conversation/orderStateReducer.js";
import { classifyMetaAttachmentPayload } from "../channels/meta/attachmentContext.js";
import type { ProductPageContext } from "../ai/productPage.js";
import type { AdProductHint } from "../ai/sellerV3.js";
import type { SellerV3Stage } from "../ai/salesStage.js";
import type { RuntimeUsagePolicy } from "../ai/runtimeKnowledge.js";
import type { SalesState, SalesStateStore } from "../conversation/salesState.js";
import {
  offerSnapshotAsAdProduct,
  type ConversationOfferSnapshot,
  type ConversationOfferSnapshotCandidate,
  type ConversationOfferSnapshotStore,
} from "../conversation/offerSnapshot.js";

export type SellerV4JobInput = {
  conversationId: string;
  inboundMessageId: string;
  rawPayload: unknown;
  messages: readonly SellerV4Message[];
  profileName?: string | null;
  knownCustomerFields?: {
    customerName?: string;
    phone?: string;
    deliveryAddress?: string;
  };
  adProduct?: AdProductHint;
  adPage?: ProductPageContext;
  offerSnapshotCandidate?: ConversationOfferSnapshotCandidate;
  passiveOrderCapture?: boolean;
  newOrderCycle?: boolean;
  reusePreviousOrderContext?: boolean;
  usagePolicy?: RuntimeUsagePolicy;
  forcedHandoffReason?: string;
  forcedHandoffDetails?: string;
};

export type SellerV4JobResult = {
  decision: SellerDecision;
  v4Decision: SellerV4Decision;
  salesState: SalesState;
  productContext: ResolvedProductContext;
  offerSnapshot?: ConversationOfferSnapshot;
  acceptedStage?: SellerV3Stage;
  stale: boolean;
};

export type SellerV4JobOptions = {
  salesStateStore: SalesStateStore;
  offerSnapshotStore?: ConversationOfferSnapshotStore;
  sellerV4: SellerV4Client;
  catalog: readonly CatalogLine[];
  playbook: string;
  modelName?: string;
  promptVersion?: string;
  now?: () => Date;
};

function latestCustomerText(messages: readonly SellerV4Message[]): string {
  return [...messages].reverse().find((message) =>
    message.role === "customer" || message.role === "client",
  )?.text ?? "";
}

function productResolutionText(messages: readonly SellerV4Message[]): string {
  return messages
    .slice(-30)
    .map((message) => message.text)
    .filter((text) => text.trim().length > 0)
    .join("\n");
}

function isUsageQuestion(text: string): boolean {
  return /(?:cum\s+(?:se\s+)?(?:folose[șs]te|utilizeaz[ăa]|aplic[ăa])|mod(?:ul)?\s+de\s+utilizare|как\s+(?:пользоваться|использовать|применять)|способ\s+применения)/iu.test(text);
}

function withoutRawDescriptions(context: ResolvedProductContext): ResolvedProductContext {
  const clean = (candidate: NonNullable<ResolvedProductContext["primary"]>) => ({
    ...candidate,
    summary: "",
  });
  return {
    ...context,
    primary: context.primary === null ? null : clean(context.primary),
    candidates: context.candidates.map(clean),
  };
}

function languageFor(messages: readonly SellerV4Message[]): "RO" | "RU" {
  const neutralWords = new Set(["ok", "okay", "okey", "da", "yes", "mhm", "угу", "ок", "окей"]);
  const languageMessage = [...messages].reverse().find((message) => {
    if (message.role !== "customer" && message.role !== "client") return false;
    if (!/\p{L}/u.test(message.text)) return false;
    const words = message.text.toLocaleLowerCase("ro-MD").match(/\p{L}+/gu) ?? [];
    return words.some((word) => !neutralWords.has(word));
  });
  return languageMessage !== undefined && /[\u0400-\u04ff]/u.test(languageMessage.text)
    ? "RU"
    : "RO";
}

function emptyOrderPatch(): SellerV4Decision["orderPatch"] {
  return {
    quantity: null,
    acceptedOfferTotal: null,
    customerName: null,
    phone: null,
    deliveryAddress: null,
    deliveryMethod: null,
    isTransnistria: null,
    confirmedByCustomer: null,
  };
}

function emptyProductPatch(): SellerV4Decision["productPatch"] {
  return { sku: null, title: null, sourceId: null, confidence: null };
}

function deterministicDecision(
  action: SellerV4Decision["action"],
  intent: string,
  stage: SellerV3Stage,
  handoffReason: string | null = null,
): SellerV4Decision {
  return {
    action,
    replyText: "",
    intent,
    stage,
    orderPatch: emptyOrderPatch(),
    productPatch: emptyProductPatch(),
    handoffReason,
    evidenceSourceIds: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  };
}

function adaptDecision(
  decision: SellerV4Decision,
  modelName: string,
  promptVersion: string,
  modelCalled: boolean,
  language: "RO" | "RU",
  validationIssues: DecisionValidationIssue[] = [],
  suppressReply = false,
  factsUsed: SellerDecision["factsUsed"] = [],
): SellerDecision {
  const action = decision.action === "none" ? "reply" : decision.action;
  return {
    action,
    language,
    replyText: decision.action === "none" ? "" : decision.replyText,
    factsUsed,
    ...(decision.handoffReason === null ? {} : { handoffReason: decision.handoffReason }),
    tokenUsage: decision.tokenUsage,
    sendable:
      !suppressReply &&
      decision.action === "reply" &&
      decision.replyText.trim().length > 0,
    validationIssues,
    attempts: modelCalled ? 1 : 0,
    promptVersion,
    modelName,
    sourceIds: decision.evidenceSourceIds,
    validatorResult: validationIssues.length > 0
      ? "rejected"
      : modelCalled ? "accepted" : "not_called_safety_handoff",
  };
}

function productContextFromState(state: SalesState, catalog: readonly CatalogLine[]): ResolvedProductContext {
  return resolveProductContext({ message: "", catalog, salesState: state });
}

// Prețurile aprobate din catalog pentru produsul principal ajung la model, ca să nu le ghicească (audit G-2).
function catalogOffersFor(
  context: ResolvedProductContext,
  catalog: readonly CatalogLine[],
): { catalogOffers?: CatalogLine["offers"] } {
  const sku = context.primary?.sku;
  if (sku === undefined) return {};
  const line = catalog.find((entry) => entry.sku === sku);
  return line === undefined || line.offers.length === 0 ? {} : { catalogOffers: line.offers };
}

function candidateOffersFor(
  context: ResolvedProductContext,
  catalog: readonly CatalogLine[],
): NonNullable<SellerV4Input["candidateOffers"]> {
  return context.candidates.flatMap((candidate) => {
    const line = catalog.find((entry) => entry.sku === candidate.sku);
    return line === undefined ? [] : [{
      sku: candidate.sku,
      title: candidate.title,
      sourceId: candidate.sourceId,
      offers: line.offers,
    }];
  });
}

function normalizedAcceptedOfferTotal(
  decision: SellerV4Decision,
  state: SalesState,
  snapshot: ConversationOfferSnapshot | undefined,
  catalogOffers: ReadonlyArray<{ quantity: number; price: number; deliveryIncluded: boolean }> | undefined,
): number | null {
  const accepted = decision.orderPatch.acceptedOfferTotal;
  const quantity = decision.orderPatch.quantity ?? state.quantity;
  if (accepted === null || quantity === null) return accepted;
  const snapshotOffer = snapshot?.offers.find((offer) => offer.quantity === quantity);
  if (snapshotOffer !== undefined) {
    const delivery = snapshotOffer.deliveryIncluded ? 0 : snapshotOffer.deliveryPrice ?? 40;
    return accepted === snapshotOffer.totalPrice + delivery
      ? snapshotOffer.totalPrice
      : accepted;
  }
  const catalogOffer = catalogOffers?.find((offer) => offer.quantity === quantity);
  if (catalogOffer !== undefined && !catalogOffer.deliveryIncluded && accepted === catalogOffer.price + 40) {
    return catalogOffer.price;
  }
  return accepted;
}

export function createSellerV4Job(options: SellerV4JobOptions) {
  const modelName = options.modelName ?? "seller-v4";
  const promptVersion = options.promptVersion ?? "seller-v4";

  return async (input: SellerV4JobInput): Promise<SellerV4JobResult> => {
    let state = await options.salesStateStore.ensure(input.conversationId);
    const ownerAtStart = state.owner;
    let offerSnapshot = await options.offerSnapshotStore?.getCurrent(input.conversationId);
    if (input.offerSnapshotCandidate !== undefined && options.offerSnapshotStore !== undefined) {
      offerSnapshot = await options.offerSnapshotStore.captureVerified(
        input.offerSnapshotCandidate,
      );
    }
    let productContext = offerSnapshot === undefined
      ? productContextFromState(state, options.catalog)
      : resolveProductContext({
          message: "",
          catalog: options.catalog,
          salesState: state,
          adProduct: offerSnapshotAsAdProduct(offerSnapshot),
        });

    const staleResult = (
      decision = deterministicDecision("none", "stale_decision", "unclear"),
    ): SellerV4JobResult => ({
      decision: adaptDecision(decision, modelName, promptVersion, false, languageFor(input.messages)),
      v4Decision: decision,
      salesState: state,
      productContext,
      ...(offerSnapshot === undefined ? {} : { offerSnapshot }),
      stale: true,
    });

    if (
      state.lastInboundMessageId !== input.inboundMessageId ||
      (state.owner !== "ai" && input.passiveOrderCapture !== true)
    ) {
      return staleResult(deterministicDecision("none", "ownership_blocked", "unclear"));
    }

    const attachmentContext = classifyMetaAttachmentPayload(input.rawPayload);
    if (attachmentContext.kind === "reaction") {
      const decision = deterministicDecision("none", "reaction", "thanks_or_vague");
      const saved = await options.salesStateStore.saveDecisionState(input.conversationId, {
        expectedVersion: state.version,
        lastInboundMessageId: input.inboundMessageId,
        lastDecisionId: `seller-v4:${input.inboundMessageId}`,
        orderPatch: decision.orderPatch,
      });
      if (saved === undefined) return staleResult();
      state = saved;
      return {
        decision: adaptDecision(decision, modelName, promptVersion, false, languageFor(input.messages)),
        v4Decision: decision,
        salesState: state,
        productContext,
        stale: false,
      };
    }
    productContext = resolveProductContext({
      message: productResolutionText(input.messages),
      catalog: options.catalog,
      salesState: state,
      ...(offerSnapshot === undefined
        ? (input.adProduct === undefined ? {} : { adProduct: input.adProduct })
        : { adProduct: offerSnapshotAsAdProduct(offerSnapshot) }),
      ...(input.adPage === undefined ? {} : { adPage: input.adPage }),
    });
    if (
      productContext.primary === null &&
      input.newOrderCycle === true &&
      input.reusePreviousOrderContext === true
    ) {
      productContext = productContextFromState(state, options.catalog);
    }

    if (productContext.primary !== null) {
      const unchanged =
        state.productSku === productContext.primary.sku &&
        state.productName === productContext.primary.title &&
        state.productSourceId === productContext.sourceId &&
        state.productConfidence === productContext.confidence;
      if (!unchanged && input.passiveOrderCapture !== true) {
        const persisted = await options.salesStateStore.saveProductContext(
          input.conversationId,
          productContext,
          state.version,
        );
        if (!persisted) return staleResult();
        const refreshed = await options.salesStateStore.get(input.conversationId);
        if (refreshed === undefined) return staleResult();
        state = refreshed;
      }
    }

    if (
      state.lastInboundMessageId !== input.inboundMessageId ||
      (state.owner !== "ai" && input.passiveOrderCapture !== true)
    ) {
      return staleResult();
    }

    const language = languageFor(input.messages);
    const saveWithoutModel = async (
      decision: SellerV4Decision,
      validationIssues: DecisionValidationIssue[] = [],
      factsUsed: SellerDecision["factsUsed"] = [],
    ): Promise<SellerV4JobResult> => {
      const lastDecisionId = `seller-v4:${input.inboundMessageId}`;
      const saved = await options.salesStateStore.saveDecisionState(input.conversationId, {
        expectedVersion: state.version,
        lastInboundMessageId: input.inboundMessageId,
        lastDecisionId,
        orderPatch: decision.orderPatch,
        ...(input.passiveOrderCapture === true
          ? { passiveOrderCapture: true, productContext }
          : productContext.primary === null ? {} : { productContext }),
      });
      if (saved === undefined) return staleResult();
      state = saved;
      return {
        decision: adaptDecision(
          decision,
          modelName,
          promptVersion,
          false,
          language,
          validationIssues,
          ownerAtStart !== "ai",
          factsUsed,
        ),
        v4Decision: decision,
        salesState: state,
        productContext,
        ...(offerSnapshot === undefined ? {} : { offerSnapshot }),
        stale: false,
      };
    };

    const knownCustomerPatch = {
      customerName: state.customerName === null
        ? input.knownCustomerFields?.customerName ?? null
        : null,
      phone: state.phone === null ? input.knownCustomerFields?.phone ?? null : null,
      deliveryAddress: state.deliveryAddress === null
        ? input.knownCustomerFields?.deliveryAddress ?? null
        : null,
    };
    const sellerState: SalesState = {
      ...state,
      customerName: state.customerName ?? knownCustomerPatch.customerName,
      phone: state.phone ?? knownCustomerPatch.phone,
      deliveryAddress: state.deliveryAddress ?? knownCustomerPatch.deliveryAddress,
      confirmedByCustomer: input.newOrderCycle === true ? false : state.confirmedByCustomer,
    };
    const sellerInput: SellerV4Input = {
      salesState: sellerState,
      productContext: withoutRawDescriptions(productContext),
      attachmentContext,
      messages: input.messages,
      playbook: options.playbook,
      ...(offerSnapshot === undefined ? {} : { offerSnapshot }),
      ...(input.profileName === undefined ? {} : { profileName: input.profileName }),
      ...(offerSnapshot === undefined ? catalogOffersFor(productContext, options.catalog) : {}),
      candidateOffers: candidateOffersFor(productContext, options.catalog),
      ...(input.usagePolicy === undefined ? {} : { usagePolicy: input.usagePolicy }),
    };
    const modelDecision = await options.sellerV4.decideV4(sellerInput);
    const effectiveModelDecision =
      state.confirmedByCustomer === true && input.newOrderCycle !== true &&
      modelDecision.action === "confirm_order"
        ? deterministicDecision("none", "already_confirmed_order", modelDecision.stage)
        : modelDecision;
    const chosenCandidate = effectiveModelDecision.productPatch.sku === null
      ? undefined
      : productContext.candidates.find((candidate) =>
          candidate.sku === effectiveModelDecision.productPatch.sku,
        );
    if (chosenCandidate !== undefined) {
      productContext = {
        primary: chosenCandidate,
        candidates: productContext.candidates,
        sourceId: chosenCandidate.sourceId,
        confidence: Math.max(0.5, effectiveModelDecision.productPatch.confidence ?? 0.75),
      };
    }
    const acceptedOfferTotal = normalizedAcceptedOfferTotal(
      effectiveModelDecision,
      state,
      offerSnapshot,
      sellerInput.catalogOffers,
    );
    const decisionWithKnownCustomer: SellerV4Decision = {
      ...effectiveModelDecision,
      orderPatch: {
        ...effectiveModelDecision.orderPatch,
        acceptedOfferTotal,
        customerName: effectiveModelDecision.orderPatch.customerName ?? knownCustomerPatch.customerName,
        phone: effectiveModelDecision.orderPatch.phone ?? knownCustomerPatch.phone,
        deliveryAddress:
          effectiveModelDecision.orderPatch.deliveryAddress ?? knownCustomerPatch.deliveryAddress,
        // În schema agentului, `confirm_order` este chiar decizia AI că clientul
        // a confirmat. Persistăm sensul acțiunii, fără o a doua poartă regex.
        confirmedByCustomer: effectiveModelDecision.action === "confirm_order"
          ? true
          : input.newOrderCycle === true
            ? false
            : effectiveModelDecision.orderPatch.confirmedByCustomer,
      },
    };
    // Modelul conduce conversația. Granița de comandă promovează numai o
    // achiziție explicită deja completă; validarea înainte de CRM rămâne fail-closed.
    const validationIssues: DecisionValidationIssue[] = [];
    const decisionInput: SellerV4Input = {
      ...sellerInput,
      productContext: withoutRawDescriptions(productContext),
      ...(offerSnapshot === undefined
        ? catalogOffersFor(productContext, options.catalog)
        : {}),
    };
    const guarded = promoteCompleteExplicitPurchase(decisionInput, decisionWithKnownCustomer);
    const corrections = groundedCustomerCorrections(
      state,
      guarded.orderPatch,
      latestCustomerText(input.messages),
    );
    const explicitCorrections: OrderStateField[] =
      guarded.action === "confirm_order" || guarded.orderPatch.confirmedByCustomer === true
      ? [...corrections, "confirmedByCustomer"]
      : input.newOrderCycle === true
        ? [...corrections, "confirmedByCustomer"]
        : corrections;
    const orderEvidence = explicitCorrections.length > 0 ? { explicitCorrections } : undefined;
    const lastDecisionId = `seller-v4:${input.inboundMessageId}`;
    const decisionStateInput = {
      expectedVersion: state.version,
      lastInboundMessageId: input.inboundMessageId,
      lastDecisionId,
      orderPatch: guarded.orderPatch,
      ...(input.passiveOrderCapture === true
        ? { passiveOrderCapture: true, productContext }
        : {}),
      ...(orderEvidence === undefined ? {} : { evidence: orderEvidence }),
      ...(input.passiveOrderCapture === true || productContext.primary === null
        ? {}
        : { productContext }),
    };
    let saved = await options.salesStateStore.saveDecisionState(
      input.conversationId,
      decisionStateInput,
    );
    if (saved === undefined && input.passiveOrderCapture === true) {
      const current = await options.salesStateStore.get(input.conversationId);
      const passiveOwner =
        current?.owner === "human" || current?.owner === "operator_required";
      if (
        current !== undefined &&
        current.lastInboundMessageId === input.inboundMessageId &&
        passiveOwner &&
        current.lastDecisionId !== lastDecisionId
      ) {
        state = current;
        saved = await options.salesStateStore.saveDecisionState(input.conversationId, {
          ...decisionStateInput,
          expectedVersion: current.version,
        });
      }
    }
    if (saved === undefined) return staleResult();

    const factsUsed: SellerDecision["factsUsed"] =
      input.usagePolicy !== undefined &&
      input.usagePolicy.instruction !== null &&
      guarded.evidenceSourceIds.includes(input.usagePolicy.sourceId)
        ? [{
            sourceId: input.usagePolicy.sourceId,
            kind: "policy",
            value: input.usagePolicy.instruction,
          }]
        : [];

    return {
      decision: adaptDecision(
        guarded,
        modelName,
        promptVersion,
        true,
        language,
        validationIssues,
        ownerAtStart !== "ai",
        factsUsed,
      ),
      v4Decision: guarded,
      salesState: saved,
      productContext,
      ...(offerSnapshot === undefined ? {} : { offerSnapshot }),
      ...(guarded.action === "reply" || guarded.action === "confirm_order" ||
        guarded.orderPatch.confirmedByCustomer === true
        ? { acceptedStage: guarded.stage }
        : {}),
      stale: false,
    };
  };
}
